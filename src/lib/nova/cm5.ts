/**
 * NOVA-CM5 (v0.5) - context mixing with
 *   - checksummed, two-way associative context buckets (collisions no longer pollute statistics),
 *   - per-context byte run history ("this context last saw X, n times in a row"),
 *   - confidence-aware mixer inputs, four selected weight sets and a second mixing layer,
 *   - three SSE/APM stages, two match models and optional primers.
 *
 * Only IEEE basic operations and integer math are used, so encoder and decoder agree everywhere.
 *
 * Payload: flags (bit0 lite) | primer id | varint stride | range coded bytes
 */
import { RangeDecoder, RangeEncoder, detTables } from "./cm";
import { primerBytes } from "./primers";
import { ByteReader, ByteWriter, NovaError } from "./util";

export interface Cm5Options {
  lite?: boolean;
  primer?: number;
  /** record / row width in bytes (0 = not record structured) */
  stride?: number;
}

const DT = new Float64Array(1024);
for (let n = 0; n < 1024; n++) DT[n] = 1 / (n + 1.35);

const FULL = 17;
const LITE = 8;

function mix32(a: number): number {
  a = Math.imul(a ^ (a >>> 16), 0x85ebca6b);
  a = Math.imul(a ^ (a >>> 13), 0xc2b2ae35);
  return a ^ (a >>> 16);
}
const h2 = (a: number, b: number) => mix32(Math.imul(a + 1, 0x2545f491) ^ (b + 0x3c6ef35f));

class Model {
  private readonly N: number;
  private readonly NI: number;
  private readonly tables: Uint32Array[] = [];
  private readonly hist: Uint16Array[] = [];
  private readonly shift: number;
  private readonly lim: Int32Array;
  private readonly h: Int32Array;
  private readonly base: Int32Array;
  private readonly idx: Int32Array;
  private readonly bh: Int32Array;
  private readonly runSm: Float64Array;
  private readonly runIdx: Int32Array;

  private readonly nmm: number;
  private readonly mmMin: number[];
  private readonly mmHt: Int32Array[] = [];
  private readonly mmPtr: Int32Array;
  private readonly mmLen: Int32Array;
  private readonly mmByte: Int32Array;
  private readonly mmSm: Float64Array[] = [];
  private readonly mmIdx: Int32Array;
  private readonly mmBits: number;

  private readonly x: Float64Array;
  private readonly W: Float64Array[] = [];
  private readonly sel = new Int32Array(4);
  private readonly dots = new Float64Array(5);
  private readonly prs = new Float64Array(4);
  private readonly w2 = new Float64Array(64 * 5).fill(0.25);
  private w2o = 0;
  private pMix = 0.5;

  private readonly apm: Float64Array[];
  private readonly apmI = new Int32Array(3);
  private apmF = 0;

  private c0 = 1;
  private bc = 0;
  private c4 = 0;
  private word = 0;
  private prevWord = 0;
  private col = 0;
  private lineStart = 0;
  private prevLine = 0;
  private nest = 0;
  private pos = 0;
  private boost = 24;

  private readonly st: Float64Array;
  private readonly sq: Float64Array;

  constructor(private readonly buf: Uint8Array, private readonly lite: boolean, private readonly stride: number) {
    const t = detTables();
    this.st = t.STRETCH;
    this.sq = t.SQ;
    this.N = lite ? LITE : FULL;
    const N = this.N;
    let bits = 16;
    const max = lite ? 19 : 21;
    while (bits < max && 1 << (bits - 3) < buf.length) bits++;
    this.shift = 32 - (bits - 4);
    for (let i = 0; i < N; i++) {
      this.tables.push(new Uint32Array(1 << bits).fill(0x80000000));
      this.hist.push(new Uint16Array(1 << (bits - 4)));
    }
    // tag words start at zero so that the first use of a bucket claims it
    for (const tb of this.tables) for (let j = 0; j < tb.length; j += 16) tb[j] = 0;
    this.lim = new Int32Array(N).fill(127);
    this.lim[0] = 255;
    this.lim[1] = 255;
    this.h = new Int32Array(N);
    this.base = new Int32Array(N);
    this.idx = new Int32Array(N);
    this.bh = new Int32Array(N);
    this.runSm = new Float64Array(N * 64).fill(0.5);
    for (let i = 0; i < N * 64; i++) this.runSm[i] = i & 1 ? 0.85 : 0.15;
    this.runIdx = new Int32Array(N);

    this.mmMin = lite ? [6] : [4, 12];
    this.nmm = this.mmMin.length;
    this.mmBits = Math.min(bits, 20);
    this.mmPtr = new Int32Array(this.nmm);
    this.mmLen = new Int32Array(this.nmm);
    this.mmByte = new Int32Array(this.nmm);
    this.mmIdx = new Int32Array(this.nmm);
    for (let m = 0; m < this.nmm; m++) {
      this.mmHt.push(new Int32Array(1 << this.mmBits));
      this.mmSm.push(new Float64Array(64).fill(0.5));
    }

    this.NI = N * 3 + this.nmm * 2 + 1;
    this.x = new Float64Array(this.NI);
    for (const sets of [256, 256, 512, 256]) this.W.push(new Float64Array(sets * this.NI).fill(1.2 / N));

    const mk = (size: number) => {
      const a = new Float64Array(size * 33);
      for (let c = 0; c < size; c++) for (let j = 0; j < 33; j++) a[c * 33 + j] = this.squash((j - 16) * 0.5);
      return a;
    };
    this.apm = [mk(65536), mk(65536), mk(65536)];
    this.contexts();
  }

  private squash(v: number): number {
    if (v > 11.99) v = 11.99;
    else if (v < -11.99) v = -11.99;
    const f = (v + 12) * 64;
    const i = f | 0;
    const sq = this.sq;
    return sq[i] + (sq[i + 1] - sq[i]) * (f - i);
  }

  /** point every context at its bucket for the current nibble */
  private lookup(second: boolean) {
    const N = this.N;
    for (let i = 0; i < N; i++) {
      const tag = (mix32(this.h[i] ^ Math.imul(this.c0, 0x6a09e667)) | 1) >>> 0;
      const t = this.tables[i];
      let b = (Math.imul(tag, 0x9e3779b1) >>> this.shift) << 4;
      if (t[b] !== tag) {
        const alt = b ^ 16;
        if (t[alt] === tag) b = alt;
        else {
          if ((t[alt + 1] & 1023) < (t[b + 1] & 1023)) b = alt;
          t.fill(0x80000000, b + 1, b + 16);
          t[b] = tag;
          this.hist[i][b >>> 4] = 0;
        }
      }
      this.base[i] = b;
      if (!second) this.bh[i] = b >>> 4;
    }
  }

  predict(): number {
    const st = this.st;
    const x = this.x;
    const bc = this.bc;
    const c0 = this.c0;
    const N = this.N;
    if (bc === 0) this.lookup(false);
    else if (bc === 4) this.lookup(true);
    const j = bc < 4 ? (1 << bc) | (c0 & ((1 << bc) - 1)) : (1 << (bc - 4)) | (c0 & ((1 << (bc - 4)) - 1));

    let k = 0;
    for (let i = 0; i < N; i++) {
      const ix = this.base[i] + j;
      this.idx[i] = ix;
      const v = this.tables[i][ix];
      if ((v & 1023) === 0) {
        x[k++] = 0;
        x[k++] = 0;
      } else {
        x[k++] = st[v >>> 20];
        x[k++] = (v / 4294967296 - 0.5) * 2.5;
      }
      // run history
      const rh = this.hist[i][this.bh[i]];
      let ri = -1;
      if (rh >>> 8) {
        const byte = rh & 255;
        if (((byte | 256) >> (8 - bc)) === c0) {
          const run = rh >>> 8;
          const bucket = run < 16 ? run : run < 32 ? 16 + ((run - 16) >> 3) : run < 128 ? 19 : 20;
          ri = i * 64 + bucket * 2 + ((byte >> (7 - bc)) & 1);
        }
      }
      this.runIdx[i] = ri;
      x[k++] = ri < 0 ? 0 : st[(this.runSm[ri] * 4095) | 0] * 0.5;
    }

    let matchState = 0;
    for (let m = 0; m < this.nmm; m++) {
      const len = this.mmLen[m];
      let si = -1;
      if (len > 0) {
        const e = this.mmByte[m] | 256;
        if (e >> (8 - bc) === c0) {
          const bit = (e >> (7 - bc)) & 1;
          const bucket = len < 16 ? len : len < 32 ? 16 + ((len - 16) >> 2) : len < 64 ? 20 + ((len - 32) >> 3) : 24;
          si = bucket * 2 + bit;
          const lm = len > 40 ? 40 : len;
          x[k++] = st[(this.mmSm[m][si] * 4095) | 0];
          x[k++] = bit ? lm / 14 : -lm / 14;
          if (m === 0) matchState = (len < 8 ? 1 : len < 24 ? 2 : 3) * 2 + bit - 1;
        }
      }
      if (si < 0) {
        x[k++] = 0;
        x[k++] = 0;
      }
      this.mmIdx[m] = si;
    }
    x[k] = 0.35;

    const NI = this.NI;
    const sel = this.sel;
    const c1 = this.c4 & 255;
    sel[0] = c0 * NI;
    sel[1] = c1 * NI;
    sel[2] = (matchState * 64 + bc * 8 + (this.lite ? 0 : ((this.c4 >>> 13) & 7))) * NI;
    sel[3] = ((this.c4 >>> 8) & 255) * NI;
    const M = this.lite ? 3 : 4;
    this.w2o = (matchState * 8 + bc) * 5;
    let z = 0;
    for (let m = 0; m < M; m++) {
      const w = this.W[m];
      const o = sel[m];
      let d = 0;
      for (let q = 0; q < NI; q++) d += w[o + q] * x[q];
      if (d > 11.9) d = 11.9;
      else if (d < -11.9) d = -11.9;
      this.dots[m] = d;
      this.prs[m] = this.squash(d);
      z += this.w2[this.w2o + m] * d;
    }
    if (z > 11.9) z = 11.9;
    else if (z < -11.9) z = -11.9;
    const pm = this.squash(z);
    this.pMix = pm;

    const s = z > 7.99 ? 7.99 : z < -7.99 ? -7.99 : z;
    const at = (s + 8) * 2;
    const lo = at | 0;
    const fr = at - lo;
    this.apmF = fr;
    const ai = this.apmI;
    ai[0] = (c0 | (c1 << 8)) * 33 + lo;
    ai[1] = (h2(this.c4 & 0xffff, c0) >>> 16) * 33 + lo;
    const e = this.mmLen[0] > 0 ? this.mmByte[0] : 0;
    ai[2] = (h2(this.lite ? this.c4 & 0xffffff : (matchState << 8) | e, c0 | (c1 << 8)) >>> 16) * 33 + lo;
    let sum = pm * 2;
    for (let a = 0; a < 3; a++) {
      const t = this.apm[a];
      sum += t[ai[a]] * (1 - fr) + t[ai[a] + 1] * fr;
    }
    let p = (sum * 13107.2) | 0; // sum / 5 * 65536
    if (p < 10) p = 10;
    else if (p > 65525) p = 65525;
    return p;
  }

  update(bit: number) {
    const N = this.N;
    const target = bit * 4194303;
    for (let i = 0; i < N; i++) {
      const t = this.tables[i];
      const ix = this.idx[i];
      const v = t[ix];
      const n = v & 1023;
      let p = v >>> 10;
      p = (p + (target - p) * DT[n]) | 0;
      t[ix] = p * 1024 + (n < this.lim[i] ? n + 1 : n);
      const ri = this.runIdx[i];
      if (ri >= 0) this.runSm[ri] += (bit - this.runSm[ri]) * 0.015;
    }
    for (let m = 0; m < this.nmm; m++) {
      const si = this.mmIdx[m];
      if (si >= 0) this.mmSm[m][si] += (bit - this.mmSm[m][si]) * 0.008;
    }

    const NI = this.NI;
    const x = this.x;
    const M = this.lite ? 3 : 4;
    const rate = 0.0045 * this.boost;
    for (let m = 0; m < M; m++) {
      const err = bit - this.prs[m];
      // skip training on already-certain bits: faster and slightly better
      if (err < 0.004 && err > -0.004) continue;
      const g = err * rate;
      const w = this.W[m];
      const o = this.sel[m];
      for (let q = 0; q < NI; q++) w[o + q] += g * x[q];
    }
    const e2 = (bit - this.pMix) * (0.0015 + 0.0004 * this.boost);
    for (let m = 0; m < M; m++) this.w2[this.w2o + m] += e2 * this.dots[m];

    const fr = this.apmF;
    for (let a = 0; a < 3; a++) {
      const t = this.apm[a];
      const i = this.apmI[a];
      t[i] += (bit - t[i]) * 0.018 * (1 - fr);
      t[i + 1] += (bit - t[i + 1]) * 0.018 * fr;
    }

    this.c0 = (this.c0 << 1) | bit;
    if (++this.bc === 8) {
      this.pushByte(this.c0 & 255);
      this.c0 = 1;
      this.bc = 0;
    }
  }

  private pushByte(c: number) {
    const N = this.N;
    for (let i = 0; i < N; i++) {
      const rh = this.hist[i];
      const at = this.bh[i];
      const v = rh[at];
      if (v >>> 8 && (v & 255) === c) rh[at] = v >>> 8 < 255 ? v + 256 : v;
      else rh[at] = 256 | c;
    }
    const buf = this.buf;
    buf[this.pos++] = c;
    const pos = this.pos;
    this.c4 = (this.c4 << 8) | c;
    const lower = c >= 65 && c <= 90 ? c + 32 : c;
    if ((lower >= 97 && lower <= 122) || c >= 128) this.word = Math.imul(this.word + lower + 1, 0x3d4d51cb);
    else if (this.word) {
      this.prevWord = this.word;
      this.word = 0;
    }
    if (c === 10) {
      this.prevLine = this.lineStart;
      this.lineStart = pos;
    }
    this.col = pos - this.lineStart;
    if (c === 40 || c === 91 || c === 123 || c === 60) this.nest = ((this.nest << 8) | c) | 0;
    else if (c === 41 || c === 93 || c === 125 || c === 62) this.nest >>>= 8;
    if ((pos & 511) === 0 && this.boost > 1) this.boost = Math.max(1, this.boost * 0.92);

    for (let m = 0; m < this.nmm; m++) {
      const min = this.mmMin[m];
      let len = this.mmLen[m];
      let ptr = this.mmPtr[m];
      if (len > 0 && buf[ptr] === c) {
        if (len < 65535) len++;
        ptr++;
      } else len = 0;
      if (pos >= min) {
        let hh = 0;
        for (let k = pos - min; k < pos; k++) hh = Math.imul(hh + buf[k] + 1, 0x2545f491);
        hh = mix32(hh) >>> (32 - this.mmBits);
        const ht = this.mmHt[m];
        if (len === 0) {
          const cand = ht[hh];
          if (cand > 0) {
            let l = 0;
            while (l < 65535 && l < cand && buf[cand - 1 - l] === buf[pos - 1 - l]) l++;
            if (l >= 2) {
              len = l;
              ptr = cand;
            }
          }
        }
        ht[hh] = pos;
      }
      this.mmLen[m] = len;
      this.mmPtr[m] = ptr;
      this.mmByte[m] = len > 0 ? buf[ptr] : 0;
    }
    this.contexts();
  }

  private contexts() {
    const h = this.h;
    const c4 = this.c4;
    const c1 = c4 & 255;
    const c2 = (c4 >>> 8) & 255;
    const buf = this.buf;
    const pos = this.pos;
    const at = (i: number) => (i >= 0 ? buf[i] : 0);
    let k = 0;
    const set = (a: number, b = 0) => {
      h[k] = h2(a + Math.imul(k, 0x100193), b);
      k++;
    };
    set(c1);
    set(c4 & 0xffff);
    set(c4 & 0xffffff);
    set(c4);
    // order 6
    set(c4, (at(pos - 5) << 8) | at(pos - 6));
    set(this.word, c1);
    const above = this.prevLine + this.col < this.lineStart ? at(this.prevLine + this.col) : 0;
    set((above << 16) | Math.min(this.col, 255), c1);
    set(this.mmLen[0] > 0 ? 256 | this.mmByte[0] : 0, c1);
    if (this.lite) return;
    set(0);
    // order 9
    let o = c4;
    for (let i = 5; i <= 9; i++) o = Math.imul(o ^ at(pos - i), 0x01000193);
    set(o);
    set(this.word, this.prevWord);
    set((c4 >>> 8) & 0xffff, 1); // skip the previous byte
    set(c4 & 0x00ff00ff, 2);
    const s = this.stride;
    if (s > 1) {
      set((at(pos - s) << 8) | at(pos - 2 * s), pos % s);
      set((at(pos - s) << 16) | (at(pos - s + 1) << 8) | c1, 3);
    } else {
      set(this.nest, c1);
      set((above << 8) | at(this.prevLine + this.col + 1), c2 === 10 ? 1 : 0);
    }
    // byte classes: letters / digits / punctuation shape of the last 8 bytes
    let shape = 0;
    for (let i = 1; i <= 8; i++) {
      const c = at(pos - i);
      const cls = c >= 97 && c <= 122 ? 1 : c >= 65 && c <= 90 ? 2 : c >= 48 && c <= 57 ? 3 : c === 32 ? 4 : c === 10 ? 5 : c < 32 ? 6 : c >= 128 ? 7 : 0;
      shape = (shape << 3) | cls;
    }
    set(shape, c1);
    // order 2 keyed by position in the word / 4-byte alignment
    set(c4 & 0xffff, 16 + (pos & 3));
  }

  feed(c: number) {
    for (let i = 7; i >= 0; i--) {
      this.predict();
      this.update((c >>> i) & 1);
    }
  }
}

function setup(n: number, primer: number, lite: boolean, stride: number) {
  const pre = primerBytes(primer);
  const buf = new Uint8Array(pre.length + n);
  const model = new Model(buf, lite, stride);
  for (let i = 0; i < pre.length; i++) model.feed(pre[i]);
  return { model, buf, start: pre.length };
}

export function cm5Encode(data: Uint8Array, opts: Cm5Options = {}, onProgress?: (f: number) => void): Uint8Array {
  const lite = !!opts.lite;
  const primer = opts.primer ?? 0;
  const stride = Math.max(0, Math.min(1 << 20, Math.floor(opts.stride ?? 0)));
  const { model } = setup(data.length, primer, lite, stride);
  const enc = new RangeEncoder((data.length >> 1) + 64);
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    for (let b = 7; b >= 0; b--) {
      const bit = (c >>> b) & 1;
      enc.encode(bit, model.predict());
      model.update(bit);
    }
    if (onProgress && (i & 16383) === 0) onProgress(i / data.length);
  }
  const w = new ByteWriter(data.length >> 1);
  w.byte(lite ? 1 : 0);
  w.byte(primer);
  w.varint(stride);
  w.bytes(enc.finish());
  return w.result();
}

export function cm5Decode(payload: Uint8Array, n: number, onProgress?: (f: number) => void): Uint8Array {
  const r = new ByteReader(payload);
  const flags = r.byte();
  const primer = r.byte();
  const stride = r.varint();
  if (flags > 1 || stride > 1 << 20) throw new NovaError("Corrupt CM5 header");
  const { model, buf, start } = setup(n, primer, flags === 1, stride);
  const dec = new RangeDecoder(payload.subarray(r.pos));
  for (let i = 0; i < n; i++) {
    let c = 1;
    while (c < 256) {
      const bit = dec.decode(model.predict());
      model.update(bit);
      c = (c << 1) | bit;
    }
    if (onProgress && (i & 16383) === 0) onProgress(i / n);
  }
  return buf.slice(start);
}

/**
 * NOVA v0.2 - Adaptive Predictive Compression.
 *
 *  - Bitwise prediction: every byte is coded as 8 binary decisions.
 *  - Multiple context lengths (order 0-6) + sparse, word, column and field contexts
 *    (the "structural intelligence" layer for source code, logs, CSV and binary records).
 *  - Two match models with different minimum lengths (long-range repetition discovery).
 *  - Adaptive probability estimation (count-based adaptive-rate counters).
 *  - Gated logistic mixing network (2 layers) + two APM/SSE refinement stages.
 *  - Custom 32-bit binary range coder with 16-bit probabilities.
 *
 * Determinism: the model only uses IEEE-754 basic operations (+ - * /), Math.imul and
 * integer ops at runtime. All lookup tables are generated from a hand-written exp()
 * that also uses only basic operations, so encoder and decoder agree on every platform.
 * There is no model file: the decoder rebuilds the exact same predictor from the archive.
 */

// ---------------------------------------------------------------------------
// Deterministic math tables
// ---------------------------------------------------------------------------
function detExp(x: number): number {
  let y = x / 1024;
  let term = 1;
  let sum = 1;
  for (let i = 1; i <= 9; i++) {
    term = (term * y) / i;
    sum += term;
  }
  for (let k = 0; k < 10; k++) sum = sum * sum;
  return sum;
}

const SQ_RES = 64;
const SQ_LIM = 12;
let SQ: Float64Array | null = null;
let STRETCH: Float64Array | null = null;
let DT: Float64Array | null = null;

function initTables() {
  if (SQ) return;
  const sq = new Float64Array(SQ_LIM * 2 * SQ_RES + 2);
  for (let i = 0; i < sq.length; i++) sq[i] = 1 / (1 + detExp(-(i / SQ_RES - SQ_LIM)));
  const st = new Float64Array(4096);
  for (let j = 0; j < 4096; j++) {
    const p = (j + 0.5) / 4096;
    let lo = -SQ_LIM;
    let hi = SQ_LIM;
    for (let it = 0; it < 48; it++) {
      const mid = (lo + hi) / 2;
      if (1 / (1 + detExp(-mid)) < p) lo = mid;
      else hi = mid;
    }
    st[j] = (lo + hi) / 2;
  }
  const dt = new Float64Array(1024);
  for (let n = 0; n < 1024; n++) dt[n] = Math.floor(65536 / (n + 1.5));
  SQ = sq;
  STRETCH = st;
  DT = dt;
}

// ---------------------------------------------------------------------------
// Range coder (carry-less, 32-bit, 16-bit probabilities)
// ---------------------------------------------------------------------------
export class RangeEncoder {
  private x1 = 0;
  private x2 = 0xffffffff;
  buf: Uint8Array;
  pos = 0;

  constructor(capacity: number) {
    this.buf = new Uint8Array(Math.max(64, capacity));
  }

  private put(b: number) {
    if (this.pos >= this.buf.length) {
      const nb = new Uint8Array(this.buf.length * 2);
      nb.set(this.buf);
      this.buf = nb;
    }
    this.buf[this.pos++] = b;
  }

  /** p1 = P(bit === 1) scaled to 1..65535 */
  encode(bit: number, p1: number) {
    const range = this.x2 - this.x1;
    const xmid = this.x1 + (range >>> 16) * p1 + (((range & 0xffff) * p1) >>> 16);
    if (bit) this.x2 = xmid;
    else this.x1 = xmid + 1;
    while (((this.x1 ^ this.x2) >>> 24) === 0) {
      this.put(this.x2 >>> 24);
      this.x1 = (this.x1 << 8) >>> 0;
      this.x2 = ((this.x2 << 8) | 255) >>> 0;
    }
  }

  finish(): Uint8Array {
    const x = this.x1;
    this.put(x >>> 24);
    this.put((x >>> 16) & 255);
    this.put((x >>> 8) & 255);
    this.put(x & 255);
    return this.buf.slice(0, this.pos);
  }
}

export class RangeDecoder {
  private x1 = 0;
  private x2 = 0xffffffff;
  private x = 0;
  private pos = 0;

  constructor(private buf: Uint8Array) {
    for (let i = 0; i < 4; i++) this.x = ((this.x << 8) | this.next()) >>> 0;
  }

  private next(): number {
    return this.pos < this.buf.length ? this.buf[this.pos++] : 0;
  }

  decode(p1: number): number {
    const range = this.x2 - this.x1;
    const xmid = this.x1 + (range >>> 16) * p1 + (((range & 0xffff) * p1) >>> 16);
    let bit: number;
    if (this.x <= xmid) {
      bit = 1;
      this.x2 = xmid;
    } else {
      bit = 0;
      this.x1 = xmid + 1;
    }
    while (((this.x1 ^ this.x2) >>> 24) === 0) {
      this.x1 = (this.x1 << 8) >>> 0;
      this.x2 = ((this.x2 << 8) | 255) >>> 0;
      this.x = ((this.x << 8) | this.next()) >>> 0;
    }
    return bit;
  }
}

// ---------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------
export interface CmProfile {
  id: number;
  name: string;
  /** context ids: 0 o0, 1 o1, 2 o2, 3 o3, 4 o4, 5 o6, 6 word, 7 sparse, 8 column, 9 field, 10 word-bigram, 11-13 record stride, 14-21 media (pixel / sample neighbourhoods) */
  ctxs: number[];
  /** uses record-stride contexts (ids 11-13); stride is stored in the archive header */
  stride?: boolean;
  /** minimum lengths of the match models */
  mm: number[];
  mixers: number;
}

/** Geometry of raw media (images / audio / video) so the model can look at pixel neighbours. */
export interface MediaParams {
  /** bytes per pixel (or per audio sample frame) */
  bpp: number;
  /** offset of the first sample byte inside the file */
  offset: number;
  /** bytes per video frame (0 = still image / audio) */
  frame: number;
}

export const CM_PROFILES: Record<number, CmProfile> = {
  1: { id: 1, name: "balanced", ctxs: [1, 2, 3, 4, 5, 6], mm: [7], mixers: 2 },
  2: { id: 2, name: "max", ctxs: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10], mm: [5, 16], mixers: 3 },
  4: { id: 4, name: "media", ctxs: [1, 2, 3, 4, 14, 15, 16, 17, 18, 19, 20, 21], stride: true, mm: [8], mixers: 3 },
  5: { id: 5, name: "media-lite", ctxs: [1, 2, 14, 16, 17, 18, 20], stride: true, mm: [8], mixers: 2 },
  3: { id: 3, name: "max+records", ctxs: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], stride: true, mm: [5, 16], mixers: 3 },
};

export function chooseTableBits(n: number): number {
  let b = 16;
  while (b < 22 && 1 << (b - 2) < n) b++;
  return b;
}

function mix32(a: number): number {
  a = Math.imul(a ^ (a >>> 16), 0x85ebca6b);
  a = Math.imul(a ^ (a >>> 13), 0xc2b2ae35);
  return a ^ (a >>> 16);
}

function isWordChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c >= 128;
}

const W_INIT = 0.18;
const LR1 = 0.012;
const LR2 = 0.0015;

// ---------------------------------------------------------------------------
// The predictor
// ---------------------------------------------------------------------------
class CmModel {
  private readonly N: number;
  private readonly NI: number;
  private readonly M: number;
  private readonly nmm: number;

  private readonly ctxIds: number[];
  private readonly tables: Uint32Array[];
  private readonly tshift: Int32Array;
  private readonly direct: Uint8Array;
  private readonly limit: Int32Array;
  private readonly h: Int32Array;
  private readonly idx: Int32Array;

  // match models
  private readonly mmMin: Int32Array;
  private readonly mmBits: number;
  private readonly mmHt: Int32Array[];
  private readonly mmPtr: Int32Array;
  private readonly mmLen: Int32Array;
  private readonly mmExp: Int32Array;
  private readonly mmCtx: Int32Array;
  private readonly mmSm: Uint32Array[];

  // mixer
  private readonly x: Float64Array;
  private readonly w: Float64Array[];
  private readonly wOff: Int32Array;
  private readonly dots: Float64Array;
  private readonly pm: Float64Array;
  private readonly w2: Float64Array;
  private w2Off = 0;
  private pFinalMix = 0.5;

  // APM
  private readonly apm1: Float32Array;
  private readonly apm2: Float32Array;
  private apm1Idx = 0;
  private apm2Idx = 0;
  private apmW = 0;

  // state
  private c0 = 1;
  private bc = 0;
  private pos = 0;
  private c4 = 0;
  private c8 = 0;
  private wordHash = 0;
  private prevWord = 0;
  private lineStart = 0;
  private prevLineStart = 0;
  private fieldNo = 0;
  private fieldHash = 0;
  private lrBoost = 6;
  private readonly bpp: number;
  private readonly nibble: boolean;
  private readonly base: Int32Array;
  private readonly mOff: number;
  private readonly mFrame: number;

  constructor(private readonly buf: Uint8Array, profile: CmProfile, bits: number, private readonly stride = 1, media?: MediaParams, legacy = false) {
    this.nibble = !legacy;
    this.base = new Int32Array(profile.ctxs.length);
    this.bpp = Math.max(1, media?.bpp ?? 1);
    this.mOff = media?.offset ?? 0;
    this.mFrame = media?.frame ?? 0;
    initTables();
    this.ctxIds = profile.ctxs;
    this.N = profile.ctxs.length;
    this.nmm = profile.mm.length;
    this.M = profile.mixers;
    this.NI = this.N + this.nmm * 2 + 1;

    this.tables = [];
    this.tshift = new Int32Array(this.N);
    this.direct = new Uint8Array(this.N);
    this.limit = new Int32Array(this.N);
    for (let i = 0; i < this.N; i++) {
      const id = profile.ctxs[i];
      let tb = bits;
      if (id === 0) {
        tb = 8;
        this.direct[i] = 1;
      } else if (id === 1) {
        tb = 16;
        this.direct[i] = 1;
      }
      const t = new Uint32Array(1 << tb);
      t.fill(0x80000000);
      this.tables.push(t);
      this.tshift[i] = 32 - tb;
      this.limit[i] = id <= 1 ? 1020 : id <= 3 ? 255 : 60;
    }
    this.h = new Int32Array(this.N);
    this.idx = new Int32Array(this.N);

    this.mmMin = Int32Array.from(profile.mm);
    this.mmBits = Math.min(bits, 22);
    this.mmHt = [];
    this.mmSm = [];
    for (let m = 0; m < this.nmm; m++) {
      this.mmHt.push(new Int32Array(1 << this.mmBits));
      const sm = new Uint32Array(2 * 40);
      sm.fill(0x80000000);
      this.mmSm.push(sm);
    }
    this.mmPtr = new Int32Array(this.nmm);
    this.mmLen = new Int32Array(this.nmm);
    this.mmExp = new Int32Array(this.nmm);
    this.mmCtx = new Int32Array(this.nmm).fill(-1);

    this.x = new Float64Array(this.NI);
    const setSizes = [256, 128, 256];
    this.w = [];
    for (let m = 0; m < this.M; m++) {
      const arr = new Float64Array(setSizes[m] * this.NI);
      arr.fill(W_INIT);
      this.w.push(arr);
    }
    this.wOff = new Int32Array(this.M);
    this.dots = new Float64Array(this.M);
    this.pm = new Float64Array(this.M);
    this.w2 = new Float64Array(8 * this.M).fill(1 / this.M);

    const sq = SQ as Float64Array;
    const mk = (size: number) => {
      const a = new Float32Array(size * 33);
      for (let c = 0; c < size; c++)
        for (let j = 0; j < 33; j++) a[c * 33 + j] = sq[Math.round(((j - 16) * 0.5 + SQ_LIM) * SQ_RES)];
      return a;
    };
    this.apm1 = mk(65536);
    this.apm2 = mk(65536);

    this.computeContexts();
  }

  private squash(x: number): number {
    const sq = SQ as Float64Array;
    if (x > 11.99) x = 11.99;
    else if (x < -11.99) x = -11.99;
    const f = (x + SQ_LIM) * SQ_RES;
    const i = f | 0;
    const fr = f - i;
    return sq[i] + (sq[i + 1] - sq[i]) * fr;
  }

  /** Probability that the next bit is 1, scaled to 16 bits. */
  p(): number {
    const st = STRETCH as Float64Array;
    const x = this.x;
    const c0 = this.c0;
    const bc = this.bc;
    const N = this.N;

    if (this.nibble) {
      // v0.3: one hashed lookup per nibble; the 15 bit-nodes of a nibble share one cache line
      const base = this.base;
      if (bc === 0 || bc === 4) {
        for (let i = 0; i < N; i++)
          if (!this.direct[i]) base[i] = (Math.imul(this.h[i] ^ Math.imul(c0, 0x9e3779b1), 0x85ebca6b) >>> this.tshift[i]) & ~15;
      }
      const j = bc < 4 ? c0 : (c0 & ((1 << (bc - 4)) - 1)) | (1 << (bc - 4));
      for (let i = 0; i < N; i++) {
        const ix = this.direct[i] ? this.h[i] + c0 : base[i] + j;
        this.idx[i] = ix;
        x[i] = st[this.tables[i][ix] >>> 20];
      }
    } else {
      for (let i = 0; i < N; i++) {
        let ix: number;
        if (this.direct[i]) ix = this.h[i] + c0;
        else ix = Math.imul(this.h[i] ^ Math.imul(c0, 0x9e3779b1), 0x85ebca6b) >>> this.tshift[i];
        this.idx[i] = ix;
        x[i] = st[this.tables[i][ix] >>> 20];
      }
    }

    let k = N;
    let mmBucket0 = 0;
    let mmBucket1 = 0;
    for (let m = 0; m < this.nmm; m++) {
      const len = this.mmLen[m];
      let ctx = -1;
      let a = 0;
      let b = 0;
      if (len > 0) {
        const e = this.mmExp[m] | 256;
        if (e >> (8 - bc) === c0) {
          const eb = (e >> (7 - bc)) & 1;
          const bucket = len < 16 ? len : len < 32 ? 16 + ((len - 16) >> 2) : len < 64 ? 20 + ((len - 32) >> 3) : len < 512 ? 24 + ((len - 64) >> 6) : 31;
          ctx = bucket * 2 + eb;
          a = st[this.mmSm[m][ctx] >>> 20];
          const lm = len > 32 ? 32 : len;
          b = eb ? lm / 12 : -lm / 12;
          const bk = len < 16 ? 1 : len < 32 ? 2 : 3;
          if (m === 0) mmBucket0 = bk;
          else mmBucket1 = bk;
        }
      }
      this.mmCtx[m] = ctx;
      x[k++] = a;
      x[k++] = b;
    }
    x[k] = 0.4;

    // layer 1
    const NI = this.NI;
    const M = this.M;
    this.wOff[0] = c0 * NI;
    this.wOff[1] = (mmBucket0 * 4 + mmBucket1) * 8 * NI + bc * NI;
    if (M > 2) this.wOff[2] = (this.c4 & 255) * NI;
    let dot2 = 0;
    const w2o = bc * M;
    this.w2Off = w2o;
    for (let m = 0; m < M; m++) {
      const w = this.w[m];
      const off = this.wOff[m];
      let d = 0;
      for (let j = 0; j < NI; j++) d += w[off + j] * x[j];
      if (d > 11.9) d = 11.9;
      else if (d < -11.9) d = -11.9;
      this.dots[m] = d;
      this.pm[m] = this.squash(d);
      dot2 += this.w2[w2o + m] * d;
    }
    if (dot2 > 11.9) dot2 = 11.9;
    else if (dot2 < -11.9) dot2 = -11.9;
    const pmix = this.squash(dot2);
    this.pFinalMix = pmix;

    // APM stages
    let s = dot2;
    if (s > 7.99) s = 7.99;
    else if (s < -7.99) s = -7.99;
    const pos = (s + 8) * 2;
    const lo = pos | 0;
    const fr = pos - lo;
    this.apmW = fr;
    const c1 = this.c4 & 255;
    const i1 = (c0 | (c1 << 8)) * 33 + lo;
    const i2 = ((mix32((this.c4 & 0xffff) * 256 + c0) >>> 16) & 0xffff) * 33 + lo;
    this.apm1Idx = i1;
    this.apm2Idx = i2;
    const a1 = this.apm1[i1] * (1 - fr) + this.apm1[i1 + 1] * fr;
    const a2 = this.apm2[i2] * (1 - fr) + this.apm2[i2 + 1] * fr;
    const pf = (pmix * 2 + a1 + a2) * 0.25;

    let p16 = (pf * 65536) | 0;
    if (p16 < 12) p16 = 12;
    else if (p16 > 65524) p16 = 65524;
    return p16;
  }

  update(bit: number) {
    const N = this.N;
    const dt = DT as Float64Array;
    const target = bit << 22;
    for (let i = 0; i < N; i++) {
      const t = this.tables[i];
      const ix = this.idx[i];
      const s = t[ix];
      const n = s & 1023;
      let p = s >>> 10;
      p += ((target - p) * dt[n]) / 65536 | 0;
      t[ix] = p * 1024 + (n < this.limit[i] ? n + 1 : n);
    }
    for (let m = 0; m < this.nmm; m++) {
      const ctx = this.mmCtx[m];
      if (ctx >= 0) {
        const sm = this.mmSm[m];
        const s = sm[ctx];
        const n = s & 1023;
        let p = s >>> 10;
        p += ((target - p) * dt[n]) / 65536 | 0;
        sm[ctx] = p * 1024 + (n < 255 ? n + 1 : n);
      }
    }

    // mixers
    const NI = this.NI;
    const M = this.M;
    const x = this.x;
    const boost = this.lrBoost;
    for (let m = 0; m < M; m++) {
      const err = (bit - this.pm[m]) * LR1 * boost;
      const w = this.w[m];
      const off = this.wOff[m];
      for (let j = 0; j < NI; j++) w[off + j] += err * x[j];
    }
    const err2 = (bit - this.pFinalMix) * LR2;
    for (let m = 0; m < M; m++) this.w2[this.w2Off + m] += err2 * this.dots[m];

    // APMs
    const fr = this.apmW;
    const a1 = this.apm1;
    const a2 = this.apm2;
    const i1 = this.apm1Idx;
    const i2 = this.apm2Idx;
    const rate = 0.02;
    a1[i1] += (bit - a1[i1]) * rate * (1 - fr);
    a1[i1 + 1] += (bit - a1[i1 + 1]) * rate * fr;
    a2[i2] += (bit - a2[i2]) * rate * (1 - fr);
    a2[i2 + 1] += (bit - a2[i2 + 1]) * rate * fr;

    // advance bit state
    this.c0 = (this.c0 << 1) | bit;
    this.bc++;
    if (this.bc === 8) {
      this.byteUpdate(this.c0 & 255);
      this.c0 = 1;
      this.bc = 0;
      if (this.lrBoost > 1 && (this.pos & 1023) === 0) this.lrBoost = Math.max(1, this.lrBoost * 0.85);
    }
  }

  private byteUpdate(c: number) {
    const buf = this.buf;
    buf[this.pos++] = c;
    const pos = this.pos;
    this.c8 = (this.c8 << 8) | (this.c4 >>> 24);
    this.c4 = (this.c4 << 8) | c;

    // word / line / field tracking
    if (isWordChar(c)) {
      this.wordHash = Math.imul(this.wordHash + c + 1, 0x3d4d51cb);
    } else if (this.wordHash !== 0) {
      this.prevWord = this.wordHash;
      this.wordHash = 0;
    }
    if (c === 10) {
      this.prevLineStart = this.lineStart;
      this.lineStart = pos;
      this.fieldNo = 0;
      this.fieldHash = 0;
    } else if (c === 44 || c === 9 || c === 124 || c === 59 || c === 32 || c === 58) {
      this.fieldNo++;
      this.fieldHash = 0;
    } else {
      this.fieldHash = Math.imul(this.fieldHash + c + 1, 0x2f0b4f35);
    }

    this.computeMatch(c);
    this.computeContexts();
  }

  private computeMatch(c: number) {
    const buf = this.buf;
    const pos = this.pos;
    for (let m = 0; m < this.nmm; m++) {
      const minLen = this.mmMin[m];
      let len = this.mmLen[m];
      let ptr = this.mmPtr[m];
      if (len > 0 && buf[ptr] === c) {
        len++;
        ptr++;
      } else len = 0;
      if (pos >= minLen) {
        let hh = 0;
        for (let k = pos - minLen; k < pos; k++) hh = Math.imul(hh + buf[k] + 1, 0x2545f491);
        hh = (mix32(hh) >>> (32 - this.mmBits)) | 0;
        const ht = this.mmHt[m];
        if (len === 0) {
          const cand = ht[hh];
          if (cand > 0) {
            let l = 0;
            while (l < 65535 && cand - 1 - l >= 0 && buf[cand - 1 - l] === buf[pos - 1 - l]) l++;
            if (l >= minLen) {
              len = l;
              ptr = cand;
            }
          }
        }
        ht[hh] = pos;
      }
      this.mmLen[m] = len;
      this.mmPtr[m] = ptr;
      this.mmExp[m] = len > 0 ? buf[ptr] : 0;
    }
  }

  private computeContexts() {
    const c4 = this.c4;
    const c1 = c4 & 255;
    const buf = this.buf;
    for (let i = 0; i < this.N; i++) {
      let hv = 0;
      switch (this.ctxIds[i]) {
        case 0:
          hv = 0;
          break;
        case 1:
          hv = c1 << 8;
          break;
        case 2:
          hv = mix32((c4 & 0xffff) + 0x10000);
          break;
        case 3:
          hv = mix32((c4 & 0xffffff) + 0x1000000);
          break;
        case 4:
          hv = mix32(c4 ^ 0x5bd1e995);
          break;
        case 5:
          hv = mix32(Math.imul(c4, 0x2f0b4f35) + (this.c8 & 0xffff) + 0x7f4a7c15);
          break;
        case 6:
          hv = mix32(this.wordHash === 0 ? c1 | 0x100 : this.wordHash);
          break;
        case 7:
          hv = mix32(((c4 >>> 8) & 0xffff) + 0x3000000);
          break;
        case 8: {
          const col = this.pos - this.lineStart;
          const ap = this.prevLineStart + col;
          const above = ap < this.lineStart ? buf[ap] : 0;
          const above2 = ap + 1 < this.lineStart ? buf[ap + 1] : 0;
          hv = mix32((above << 16) | (above2 << 8) | c1 | 0x4000000);
          break;
        }
        case 9:
          hv = mix32(Math.imul(this.fieldNo + 1, 0x9e3779b1) ^ this.fieldHash);
          break;
        case 10:
          hv = mix32(Math.imul(this.prevWord, 0x2f0b4f35) ^ (this.wordHash === 0 ? c1 : this.wordHash));
          break;
        case 14:
        case 15:
        case 16:
        case 17:
        case 18:
        case 19:
        case 20:
        case 21: {
          const S = this.stride;
          const B = this.bpp;
          const p = this.pos;
          const rel = p - this.mOff;
          const ch = rel >= 0 ? rel % B : 0;
          const W = p >= B ? buf[p - B] : 0;
          const WW = p >= 2 * B ? buf[p - 2 * B] : 0;
          const N = p >= S ? buf[p - S] : 0;
          const NW = p >= S + B ? buf[p - S - B] : 0;
          const NE = p >= S && S > B ? buf[p - S + B] : 0;
          const id = this.ctxIds[i];
          if (id === 14) hv = mix32((((W << 16) | (N << 8) | ch) >>> 0) + 0x0e000000);
          else if (id === 15) hv = mix32((((W >> 2) << 18) | ((N >> 2) << 12) | ((NW >> 2) << 6) | ch) + 0x0f000000);
          else if (id === 16) {
            let g = W + N - NW;
            g = g < 0 ? 0 : g > 255 ? 255 : g;
            hv = mix32(((g << 8) | ch) + 0x10000000);
          } else if (id === 17) hv = mix32((((N >> 1) << 16) | ((NE >> 1) << 8) | ch) + 0x11000000);
          else if (id === 18) {
            // inter-channel: predict this channel from the previous one plus the horizontal change in it
            let g = ch > 0 ? c1 + W - (p > B ? buf[p - B - 1] : 0) : N;
            g = g < 0 ? 0 : g > 255 ? 255 : g;
            hv = mix32(((g << 16) | (c1 << 8) | ch) + 0x12000000);
          } else if (id === 19) hv = mix32(((((W + N) >> 1) << 16) | ((c1 >> 3) << 8) | ch) + 0x13000000);
          else if (id === 20) {
            const F = this.mFrame;
            if (F > 0 && p >= F) {
              const T = buf[p - F];
              const TW = p > F + B ? buf[p - F - B] : 0;
              let g = T + W - TW;
              g = g < 0 ? 0 : g > 255 ? 255 : g;
              hv = mix32(((g << 16) | (T << 8) | ch) + 0x14000000);
            } else {
              const NN = p >= 2 * S ? buf[p - 2 * S] : 0;
              let g = 2 * N - NN;
              g = g < 0 ? 0 : g > 255 ? 255 : g;
              hv = mix32(((g << 16) | (N << 8) | ch) + 0x14000000);
            }
          } else {
            let g = 2 * W - WW;
            g = g < 0 ? 0 : g > 255 ? 255 : g;
            hv = mix32(((g << 16) | (c1 << 8) | ch) + 0x15000000);
          }
          break;
        }
        case 11:
        case 12:
        case 13: {
          const S = this.stride;
          const p = this.pos;
          const above = p >= S ? buf[p - S] : 0;
          const above2 = p >= 2 * S ? buf[p - 2 * S] : 0;
          const col = p % S;
          if (this.ctxIds[i] === 11) hv = mix32(((above << 16) | (above2 << 8) | col) + 0x0b000000);
          else if (this.ctxIds[i] === 12) hv = mix32(((c1 << 16) | (above << 8) | col) + 0x0c000000);
          else hv = mix32((((2 * above - above2) & 255) << 16) | (col << 8) | (c1 >> 4) | 0x0d000000);
          break;
        }
      }
      this.h[i] = hv;
    }
  }
}

// ---------------------------------------------------------------------------
// Public encode/decode
// ---------------------------------------------------------------------------
export type ProgressFn = (fraction: number) => void;

export function cmEncode(data: Uint8Array, profileId: number, bits: number, onProgress?: ProgressFn, stride = 1, media?: MediaParams, legacy = false): Uint8Array {
  const profile = CM_PROFILES[profileId];
  if (!profile) throw new Error("Unknown CM profile " + profileId);
  const n = data.length;
  // The model writes each byte into its history buffer after coding it; for the encoder we give it
  // a private zero buffer so it can never "peek" at future data.
  const hist = new Uint8Array(n);
  const model = new CmModel(hist, profile, bits, stride, media, legacy);
  const enc = new RangeEncoder((n >> 2) + 64);
  for (let i = 0; i < n; i++) {
    const c = data[i];
    for (let b = 7; b >= 0; b--) {
      const bit = (c >> b) & 1;
      enc.encode(bit, model.p());
      model.update(bit);
    }
    if (onProgress && (i & 0xffff) === 0xffff) onProgress((i + 1) / n);
  }
  return enc.finish();
}

export function cmDecode(payload: Uint8Array, originalLength: number, profileId: number, bits: number, onProgress?: ProgressFn, stride = 1, media?: MediaParams, legacy = false): Uint8Array {
  const profile = CM_PROFILES[profileId];
  if (!profile) throw new Error("Unknown CM profile " + profileId);
  const out = new Uint8Array(originalLength);
  const model = new CmModel(out, profile, bits, stride, media, legacy);
  const dec = new RangeDecoder(payload);
  for (let i = 0; i < originalLength; i++) {
    for (let b = 0; b < 8; b++) {
      const bit = dec.decode(model.p());
      model.update(bit);
    }
    if (onProgress && (i & 0xffff) === 0xffff) onProgress((i + 1) / originalLength);
  }
  return out;
}

/** Analytic estimate (bytes) of the memory the predictor allocates for a given profile and input size. */
export function estimateCmMemory(profileId: number, n: number): number {
  const p = CM_PROFILES[profileId];
  if (!p) return 0;
  const bits = chooseTableBits(n);
  let total = n; // history buffer
  for (const id of p.ctxs) total += 4 * (id === 0 ? 256 : id === 1 ? 65536 : 1 << bits);
  total += p.mm.length * (4 * (1 << Math.min(bits, 22)));
  total += 2 * 65536 * 33 * 4; // APMs
  total += p.mixers * 256 * (p.ctxs.length + p.mm.length * 2 + 1) * 8;
  return total;
}

/** Deterministic squash / stretch tables, shared with the v0.4 media coders. */
export function detTables() {
  initTables();
  return { SQ: SQ as Float64Array, STRETCH: STRETCH as Float64Array, SQ_RES, SQ_LIM };
}

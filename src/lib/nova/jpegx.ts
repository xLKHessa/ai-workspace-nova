/**
 * NOVA-JPEG v0.4 - lossless recompression of baseline AND progressive Huffman JPEG.
 *
 *  1. decode every scan into quantised DCT coefficients,
 *  2. prove each scan can be rebuilt bit for bit (libjpeg encoding rules), otherwise give up,
 *  3. code the coefficients with block-boundary prediction: edge coefficients and DC are predicted
 *     from the pixels of the neighbouring blocks, everything is context mixed,
 *  4. keep all marker segments verbatim.
 */
import { Ent, ResidualCoder } from "./mix";
import { ByteReader, ByteWriter, NovaError, bytesEqual } from "./util";

const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15,
  23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];
const INV = new Int32Array(64);
ZIGZAG.forEach((n, k) => (INV[n] = k));

interface Huff {
  lut: Uint16Array;
  code: Uint16Array;
  len: Uint8Array;
}
interface Comp {
  id: number;
  h: number;
  v: number;
  q: number;
  bw: number;
  bh: number;
  /** blocks covered by a non-interleaved scan */
  sw: number;
  sh: number;
}
interface State {
  dc: (Huff | null)[];
  ac: (Huff | null)[];
  quant: Int32Array[];
  restart: number;
  progressive: boolean;
  comps: Comp[];
  mcusX: number;
  mcusY: number;
}
interface Scan {
  comps: { ci: number; dc: number; ac: number }[];
  ss: number;
  se: number;
  ah: number;
  al: number;
  /** offset of the first entropy coded byte */
  start: number;
}

function buildHuff(counts: Uint8Array, symbols: Uint8Array): Huff {
  const lut = new Uint16Array(65536);
  const code = new Uint16Array(256);
  const len = new Uint8Array(256);
  let c = 0;
  let k = 0;
  for (let l = 1; l <= 16; l++) {
    for (let i = 0; i < counts[l - 1]; i++) {
      const sym = symbols[k++];
      if (c >= 1 << l) throw new NovaError("bad huffman table");
      code[sym] = c;
      len[sym] = l;
      lut.fill((l << 8) | sym, c << (16 - l), (c + 1) << (16 - l));
      c++;
    }
    c <<= 1;
  }
  return { lut, code, len };
}

const newState = (): State => ({
  dc: [null, null, null, null],
  ac: [null, null, null, null],
  quant: [0, 1, 2, 3].map(() => new Int32Array(64).fill(1)),
  restart: 0,
  progressive: false,
  comps: [],
  mcusX: 0,
  mcusY: 0,
});

/** Process marker segments from `pos` up to and including the next SOS. */
function readHeader(d: Uint8Array, pos: number, st: State, soi = pos === 0): Scan | null {
  if (soi) {
    if (d[0] !== 0xff || d[1] !== 0xd8) return null;
    pos = 2;
  }
  while (pos + 4 <= d.length) {
    if (d[pos] !== 0xff) return null;
    const marker = d[pos + 1];
    if (marker === 0xff) {
      pos++;
      continue;
    }
    const len = (d[pos + 2] << 8) | d[pos + 3];
    const seg = pos + 4;
    const end = pos + 2 + len;
    if (len < 2 || end > d.length || marker === 0xd9) return null;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (d[seg] !== 8 || st.comps.length) return null;
      const height = (d[seg + 1] << 8) | d[seg + 2];
      const width = (d[seg + 3] << 8) | d[seg + 4];
      const nc = d[seg + 5];
      if (!width || !height || nc < 1 || nc > 4 || len < 8 + nc * 3 || width * height > 1 << 27) return null;
      st.progressive = marker === 0xc2;
      let mh = 1;
      let mv = 1;
      for (let i = 0; i < nc; i++) {
        const o = seg + 6 + i * 3;
        const h = d[o + 1] >> 4;
        const v = d[o + 1] & 15;
        if (h < 1 || h > 4 || v < 1 || v > 4) return null;
        mh = Math.max(mh, h);
        mv = Math.max(mv, v);
        st.comps.push({ id: d[o], h, v, q: d[o + 2] & 3, bw: 0, bh: 0, sw: 0, sh: 0 });
      }
      st.mcusX = Math.ceil(width / (8 * mh));
      st.mcusY = Math.ceil(height / (8 * mv));
      for (const c of st.comps) {
        c.bw = st.mcusX * c.h;
        c.bh = st.mcusY * c.v;
        c.sw = Math.ceil(Math.ceil((width * c.h) / mh) / 8);
        c.sh = Math.ceil(Math.ceil((height * c.v) / mv) / 8);
      }
    } else if (marker >= 0xc3 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return null;
    } else if (marker === 0xc4) {
      let p = seg;
      while (p + 17 <= end) {
        const tc = d[p] >> 4;
        const th = d[p] & 15;
        if (tc > 1 || th > 3) return null;
        const counts = d.subarray(p + 1, p + 17);
        const total = counts.reduce((s, v) => s + v, 0);
        if (total > 256 || p + 17 + total > end) return null;
        (tc === 0 ? st.dc : st.ac)[th] = buildHuff(counts, d.subarray(p + 17, p + 17 + total));
        p += 17 + total;
      }
    } else if (marker === 0xdb) {
      let p = seg;
      while (p < end) {
        const wide = d[p] >> 4;
        const t = st.quant[d[p] & 3];
        p++;
        for (let k = 0; k < 64; k++) {
          t[k] = Math.max(1, wide ? (d[p] << 8) | d[p + 1] : d[p]);
          p += wide ? 2 : 1;
        }
      }
    } else if (marker === 0xdd) {
      st.restart = (d[seg] << 8) | d[seg + 1];
    } else if (marker === 0xda) {
      const ns = d[seg];
      if (!st.comps.length || ns < 1 || ns > 4 || len !== 6 + 2 * ns) return null;
      const comps: Scan["comps"] = [];
      for (let i = 0; i < ns; i++) {
        const ci = st.comps.findIndex((c) => c.id === d[seg + 1 + i * 2]);
        if (ci < 0) return null;
        const t = d[seg + 2 + i * 2];
        comps.push({ ci, dc: t >> 4, ac: t & 15 });
      }
      const ss = d[seg + 1 + ns * 2];
      const se = d[seg + 2 + ns * 2];
      const a = d[seg + 3 + ns * 2];
      const scan = { comps, ss, se, ah: a >> 4, al: a & 15, start: end };
      if (se > 63 || ss > se || scan.al > 13) return null;
      if (!st.progressive && (ss !== 0 || se !== 63 || a !== 0)) return null;
      if (st.progressive && ((ss === 0 && se !== 0) || (ss > 0 && ns !== 1))) return null;
      for (const c of comps) {
        if (ss === 0 && scan.ah === 0 && !st.dc[c.dc]) return null;
        if (se > 0 && !st.ac[c.ac]) return null;
      }
      return scan;
    }
    pos = end;
  }
  return null;
}

class BitReader {
  private pos = 0;
  private acc = 0;
  private n = 0;
  constructor(private readonly buf: Uint8Array) {}
  private fill() {
    while (this.n <= 24) {
      this.acc = ((this.acc << 8) | (this.pos < this.buf.length ? this.buf[this.pos] : 0)) >>> 0;
      this.pos++;
      this.n += 8;
    }
  }
  sym(h: Huff | null): number {
    if (this.n < 16) this.fill();
    const e = (h as Huff).lut[(this.acc >>> (this.n - 16)) & 0xffff];
    if (!e) throw new NovaError("bad jpeg code");
    this.n -= e >> 8;
    return e & 255;
  }
  bits(k: number): number {
    if (k === 0) return 0;
    if (this.n < k) this.fill();
    this.n -= k;
    return (this.acc >>> this.n) & ((1 << k) - 1);
  }
  extend(s: number): number {
    const v = this.bits(s);
    return s && v < 1 << (s - 1) ? v - (1 << s) + 1 : v;
  }
  get overrun() {
    return this.pos - (this.n >> 3) > this.buf.length + 4;
  }
}

class BitWriter {
  private out = new ByteWriter(4096);
  private acc = 0;
  private n = 0;
  constructor(private readonly pad: number) {}
  write(v: number, len: number) {
    for (let left = len; left > 0; ) {
      const k = Math.min(left, 16);
      left -= k;
      this.acc = ((this.acc << k) | ((v >>> left) & ((1 << k) - 1))) >>> 0;
      this.n += k;
      while (this.n >= 8) {
        const b = (this.acc >>> (this.n - 8)) & 255;
        this.out.byte(b);
        if (b === 255) this.out.byte(0);
        this.n -= 8;
      }
      this.acc &= (1 << this.n) - 1;
    }
  }
  sym(h: Huff | null, s: number) {
    const t = h as Huff;
    if (!t.len[s]) throw new NovaError("symbol missing from table");
    this.write(t.code[s], t.len[s]);
  }
  align() {
    if (this.n > 0) this.write(this.pad ? 255 : 0, 8 - this.n);
  }
  marker(m: number) {
    this.align();
    this.out.byte(255);
    this.out.byte(m);
  }
  result() {
    this.align();
    return this.out.result();
  }
}

/** Visit the blocks of a scan in coding order; `mcu` marks the start of each restart unit. */
function walk(st: State, scan: Scan, mcu: (i: number) => void, block: (ci: number, slot: number, off: number) => void) {
  let count = 0;
  if (scan.comps.length === 1) {
    const ci = scan.comps[0].ci;
    const c = st.comps[ci];
    for (let y = 0; y < c.sh; y++)
      for (let x = 0; x < c.sw; x++) {
        mcu(count++);
        block(ci, 0, (y * c.bw + x) * 64);
      }
    return;
  }
  for (let my = 0; my < st.mcusY; my++)
    for (let mx = 0; mx < st.mcusX; mx++) {
      mcu(count++);
      scan.comps.forEach(({ ci }, slot) => {
        const c = st.comps[ci];
        for (let v = 0; v < c.v; v++) for (let h = 0; h < c.h; h++) block(ci, slot, ((my * c.v + v) * c.bw + mx * c.h + h) * 64);
      });
    }
}

function decodeScan(d: Uint8Array, st: State, scan: Scan, coefs: Int16Array[]): number {
  // unstuff the entropy data and split at restart markers
  const segments: Uint8Array[] = [];
  let cur = new ByteWriter(4096);
  let i = scan.start;
  for (;;) {
    if (i >= d.length) throw new NovaError("truncated scan");
    const b = d[i];
    if (b !== 0xff) {
      cur.byte(b);
      i++;
    } else if (d[i + 1] === 0) {
      cur.byte(255);
      i += 2;
    } else if (d[i + 1] >= 0xd0 && d[i + 1] <= 0xd7) {
      segments.push(cur.result());
      cur = new ByteWriter(4096);
      i += 2;
    } else break;
  }
  segments.push(cur.result());
  let seg = 0;
  let br = new BitReader(segments[0]);
  const pred = new Int32Array(4);
  let eobrun = 0;
  const { ss, se, ah, al } = scan;
  const p1 = 1 << al;
  walk(
    st,
    scan,
    (n) => {
      if (br.overrun) throw new NovaError("scan overrun");
      if (st.restart && n > 0 && n % st.restart === 0) {
        if (++seg >= segments.length) throw new NovaError("missing restart");
        br = new BitReader(segments[seg]);
        pred.fill(0);
        eobrun = 0;
      }
    },
    (ci, slot, off) => {
      const a = coefs[ci];
      const t = scan.comps[slot];
      if (!st.progressive) {
        pred[slot] += br.extend(br.sym(st.dc[t.dc]));
        a[off] = pred[slot];
        for (let k = 1; k < 64; k++) {
          const rs = br.sym(st.ac[t.ac]);
          const s = rs & 15;
          if (!s) {
            if (rs !== 0xf0) break;
            k += 15;
            continue;
          }
          k += rs >> 4;
          if (k > 63) throw new NovaError("bad run");
          a[off + k] = br.extend(s);
        }
      } else if (ss === 0) {
        if (ah) a[off] |= br.bits(1) << al;
        else {
          pred[slot] += br.extend(br.sym(st.dc[t.dc]));
          a[off] = pred[slot] * p1;
        }
      } else if (!ah) {
        if (eobrun) {
          eobrun--;
          return;
        }
        for (let k = ss; k <= se; k++) {
          const rs = br.sym(st.ac[t.ac]);
          const s = rs & 15;
          const r = rs >> 4;
          if (s) {
            k += r;
            if (k > se) throw new NovaError("bad run");
            a[off + k] = br.extend(s) * p1;
          } else if (r === 15) k += 15;
          else {
            eobrun = (1 << r) + br.bits(r) - 1;
            break;
          }
        }
      } else {
        const refine = (k: number) => {
          const v = a[off + k];
          if (br.bits(1) && !(Math.abs(v) & p1)) a[off + k] = v + (v >= 0 ? p1 : -p1);
        };
        let k = ss;
        if (!eobrun) {
          for (; k <= se; k++) {
            const rs = br.sym(st.ac[t.ac]);
            let r = rs >> 4;
            let val = 0;
            if (rs & 15) val = br.bits(1) ? p1 : -p1;
            else if (r !== 15) {
              eobrun = (1 << r) + br.bits(r);
              break;
            }
            for (; k <= se; k++) {
              if (a[off + k]) refine(k);
              else if (--r < 0) break;
            }
            if (val && k <= se) a[off + k] = val;
          }
        }
        if (eobrun) {
          for (; k <= se; k++) if (a[off + k]) refine(k);
          eobrun--;
        }
      }
    },
  );
  return i;
}

const bitLen = (v: number) => 32 - Math.clz32(v);

function encodeScan(st: State, scan: Scan, coefs: Int16Array[], pad: number): Uint8Array {
  const bw = new BitWriter(pad);
  const pred = new Int32Array(4);
  const { ss, se, ah, al } = scan;
  let eobrun = 0;
  let pending: number[] = [];
  let rst = 0;
  const value = (v: number, s: number) => bw.write(v < 0 ? v - 1 : v, s);
  const dcDiff = (slot: number, v: number) => {
    const diff = v - pred[slot];
    pred[slot] = v;
    const s = bitLen(Math.abs(diff));
    bw.sym(st.dc[scan.comps[slot].dc], s);
    value(diff, s);
  };
  const flushEob = () => {
    if (!eobrun) return;
    const nb = bitLen(eobrun) - 1;
    bw.sym(st.ac[scan.comps[0].ac], nb << 4);
    bw.write(eobrun, nb);
    eobrun = 0;
    for (const b of pending) bw.write(b, 1);
    pending = [];
  };
  const abs = new Int32Array(64);
  walk(
    st,
    scan,
    (n) => {
      if (st.restart && n > 0 && n % st.restart === 0) {
        flushEob();
        bw.marker(0xd0 + (rst++ & 7));
        pred.fill(0);
      }
    },
    (ci, slot, off) => {
      const a = coefs[ci];
      const table = st.ac[scan.comps[slot].ac];
      if (!st.progressive) {
        dcDiff(slot, a[off]);
        let last = 63;
        while (last > 0 && !a[off + last]) last--;
        let run = 0;
        for (let k = 1; k <= last; k++) {
          const v = a[off + k];
          if (!v) {
            run++;
            continue;
          }
          for (; run > 15; run -= 16) bw.sym(table, 0xf0);
          const s = bitLen(Math.abs(v));
          bw.sym(table, (run << 4) | s);
          value(v, s);
          run = 0;
        }
        if (last < 63) bw.sym(table, 0);
      } else if (ss === 0) {
        if (ah) bw.write((a[off] >> al) & 1, 1);
        else dcDiff(slot, a[off] >> al);
      } else if (!ah) {
        let r = 0;
        for (let k = ss; k <= se; k++) {
          const v = a[off + k];
          const m = Math.abs(v) >> al;
          if (!m) {
            r++;
            continue;
          }
          flushEob();
          for (; r > 15; r -= 16) bw.sym(table, 0xf0);
          const s = bitLen(m);
          bw.sym(table, (r << 4) | s);
          bw.write(v < 0 ? ~m : m, s);
          r = 0;
        }
        if (r > 0 && ++eobrun === 0x7fff) flushEob();
      } else {
        let eob = 0;
        for (let k = ss; k <= se; k++) {
          abs[k] = Math.abs(a[off + k]) >> al;
          if (abs[k] === 1) eob = k;
        }
        let r = 0;
        let local: number[] = [];
        const flushLocal = () => {
          for (const b of local) bw.write(b, 1);
          local = [];
        };
        for (let k = ss; k <= se; k++) {
          const m = abs[k];
          if (!m) {
            r++;
            continue;
          }
          while (r > 15 && k <= eob) {
            flushEob();
            bw.sym(table, 0xf0);
            r -= 16;
            flushLocal();
          }
          if (m > 1) {
            local.push(m & 1);
            continue;
          }
          flushEob();
          bw.sym(table, (r << 4) | 1);
          bw.write(a[off + k] < 0 ? 0 : 1, 1);
          flushLocal();
          r = 0;
        }
        if (r > 0 || local.length) {
          eobrun++;
          for (const b of local) pending.push(b);
          if (eobrun === 0x7fff || pending.length > 937) flushEob();
        }
      }
    },
  );
  flushEob();
  return bw.result();
}

// ---------------------------------------------------------------------------
// Coefficient model
// ---------------------------------------------------------------------------
const EDGE_K = [2896, 4017, 3784, 3406, 2896, 2276, 1567, 799];
const IDCT: number[][] = Array.from({ length: 8 }, (_, u) => Array.from({ length: 8 }, (_, x) => Math.round(8192 * (u ? 0.5 : Math.SQRT1_2 / 2) * Math.cos(((2 * x + 1) * u * Math.PI) / 16))));
/** zig-zag positions of the 7x7 interior, in coding order */
const INTERIOR = Array.from({ length: 64 }, (_, k) => k).filter((k) => ZIGZAG[k] > 8 && (ZIGZAG[k] & 7) > 0);

const bucket = (v: number) => Math.min(11, bitLen(v));
const signedBucket = (v: number) => {
  const m = Math.min(11, bitLen(Math.round(Math.abs(v) * 2)));
  return v < 0 ? 12 - m : 12 + m;
};

/** dequantised natural-order block -> pixels (times 8192^2) */
function idct(f: Float64Array, out: Float64Array, tmp: Float64Array) {
  for (let v = 0; v < 8; v++)
    for (let x = 0; x < 8; x++) {
      let s = 0;
      for (let u = 0; u < 8; u++) s += f[v * 8 + u] * IDCT[u][x];
      tmp[v * 8 + x] = s;
    }
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 8; x++) {
      let s = 0;
      for (let v = 0; v < 8; v++) s += tmp[v * 8 + x] * IDCT[v][y];
      out[y * 8 + x] = s / 67108864;
    }
}

function codeCoefs(ent: Ent, st: State, coefs: Int16Array[], onProgress?: (f: number) => void) {
  const count = new ResidualCoder([64 * 2, 64 * 64 * 2], 2);
  const inner = new ResidualCoder([64 * 12 * 2, 64 * 12 * 2, 10 * 12 * 12 * 2, 64 * 144 * 2], 64 * 2);
  const edge = new ResidualCoder([15 * 25 * 2, 15 * 12 * 12 * 2, 15 * 8 * 25 * 2], 15 * 2);
  const dcm = new ResidualCoder([16 * 2, 16 * 12 * 2, 144 * 2], 16 * 2);
  const q = new Float64Array(64);
  const cur = new Float64Array(64);
  const pix = new Float64Array(64);
  const tmp = new Float64Array(64);

  st.comps.forEach((comp, ci) => {
    const cls = ci === 0 ? 0 : 1;
    const a = coefs[ci];
    const { bw, bh } = comp;
    for (let k = 0; k < 64; k++) q[ZIGZAG[k]] = st.quant[comp.q][k];
    const nzs = new Uint8Array(bw * bh);
    // bottom two pixel rows / right two pixel columns of every decoded block
    const bottom = new Float64Array(bw * bh * 16);
    const right = new Float64Array(bw * bh * 16);
    let lastDcErr = 0;

    for (let by = 0; by < bh; by++) {
      for (let bx = 0; bx < bw; bx++) {
        const bi = by * bw + bx;
        const off = bi * 64;
        const A = by > 0 ? (bi - bw) * 64 : -1;
        const L = bx > 0 ? (bi - 1) * 64 : -1;
        const AL = A >= 0 && L >= 0 ? (bi - bw - 1) * 64 : -1;

        // ---- 7x7 interior ----
        let nz = 0;
        for (const k of INTERIOR) if (a[off + k]) nz++;
        const na = A >= 0 ? nzs[bi - bw] : -1;
        const nl = L >= 0 ? nzs[bi - 1] : -1;
        const expect = na >= 0 && nl >= 0 ? (na + nl + 1) >> 1 : na >= 0 ? na : nl >= 0 ? nl : 0;
        count.ctx[0] = expect * 2 + cls;
        count.ctx[1] = ((Math.max(0, na) >> 0) * 64 + Math.max(0, nl)) * 2 + cls;
        nz = expect + count.code(ent, cls, nz - expect);
        if (nz < 0 || nz > 49) throw new NovaError("Corrupt NOVA-JPEG stream");
        nzs[bi] = nz;
        let left = nz;
        for (let j = 0; j < 49 && left > 0; j++) {
          const k = INTERIOR[j];
          const nat = ZIGZAG[k];
          const va = A >= 0 ? Math.abs(a[A + k]) : 0;
          const vl = L >= 0 ? Math.abs(a[L + k]) : 0;
          const vd = AL >= 0 ? Math.abs(a[AL + k]) : 0;
          const around = A >= 0 && L >= 0 ? (13 * va + 13 * vl + 6 * vd) >> 3 : A >= 0 ? va * 4 : L >= 0 ? vl * 4 : 0;
          // only interior neighbours: the edge coefficients are not decoded yet
          const iu = nat >= 16 ? Math.abs(a[off + INV[nat - 8]]) : va;
          const il = (nat & 7) > 1 ? Math.abs(a[off + INV[nat - 1]]) : vl;
          const b1 = bucket(around);
          const b2 = bucket(iu + il);
          inner.ctx[0] = (k * 12 + b1) * 2 + cls;
          inner.ctx[1] = (k * 12 + b2) * 2 + cls;
          inner.ctx[2] = ((Math.min(9, left) * 12 + b1) * 12 + b2) * 2 + cls;
          inner.ctx[3] = (k * 144 + bucket(va) * 12 + bucket(vl)) * 2 + cls;
          const v = inner.code(ent, k * 2 + cls, a[off + k]);
          a[off + k] = v;
          if (v) left--;
        }

        // ---- first row and first column, predicted across the block boundary ----
        const nzb = bucket(nz);
        for (let dir = 0; dir < 2; dir++) {
          const nb = dir === 0 ? A : L;
          const along = dir === 0 ? 1 : 8;
          const across = dir === 0 ? 8 : 1;
          let en = 0;
          for (let u = 1; u < 8; u++) if (a[off + INV[u * along]]) en++;
          count.ctx[0] = (32 + dir * 12 + nzb) * 2 + cls;
          count.ctx[1] = (2048 + dir * 1024 + nz * 8) * 2 + cls;
          let prevNz = 0;
          if (nb >= 0) for (let u = 1; u < 8; u++) if (a[nb + INV[u * along]]) prevNz++;
          count.ctx[1] += prevNz * 2;
          en = count.code(ent, cls, en);
          if (en < 0 || en > 7) throw new NovaError("Corrupt NOVA-JPEG stream");
          for (let u = 1; u < 8 && en > 0; u++) {
            const k = INV[u * along];
            let p = 0;
            let ps = 0;
            if (nb >= 0) {
              let s = 0;
              for (let v = 0; v < 8; v++) {
                const n = u * along + v * across;
                const kk = INV[n];
                s += a[nb + kk] * q[n] * EDGE_K[v] * (v & 1 ? -1 : 1);
                if (v) s -= a[off + kk] * q[n] * EDGE_K[v];
              }
              p = s / EDGE_K[0] / q[u * along];
              ps = signedBucket(p);
            } else ps = 0;
            const slot = dir * 7 + u - 1;
            const va = A >= 0 ? Math.abs(a[A + k]) : 0;
            const vl = L >= 0 ? Math.abs(a[L + k]) : 0;
            edge.ctx[0] = (slot * 25 + ps) * 2 + cls;
            edge.ctx[1] = ((slot * 12 + bucket(va)) * 12 + bucket(vl)) * 2 + cls;
            edge.ctx[2] = ((slot * 8 + en) * 25 + ps) * 2 + cls;
            const v = edge.code(ent, slot * 2 + cls, a[off + k]);
            a[off + k] = v;
            if (v) en--;
          }
        }

        // ---- DC, predicted by continuing the neighbouring pixel gradients ----
        const dcTrue = a[off];
        for (let k = 1; k < 64; k++) cur[ZIGZAG[k]] = a[off + k] * q[ZIGZAG[k]];
        cur[0] = 0;
        idct(cur, pix, tmp);
        let sum = 0;
        let lo = Infinity;
        let hi = -Infinity;
        let n = 0;
        const add = (e: number) => {
          sum += e;
          n++;
          if (e < lo) lo = e;
          if (e > hi) hi = e;
        };
        if (A >= 0) {
          const o = (bi - bw) * 16;
          for (let x = 0; x < 8; x++) add(bottom[o + 8 + x] + (bottom[o + 8 + x] - bottom[o + x]) / 2 - (pix[x] - (pix[8 + x] - pix[x]) / 2));
        }
        if (L >= 0) {
          const o = (bi - 1) * 16;
          for (let y = 0; y < 8; y++) add(right[o + 8 + y] + (right[o + 8 + y] - right[o + y]) / 2 - (pix[y * 8] - (pix[y * 8 + 1] - pix[y * 8]) / 2));
        }
        const pred = n ? Math.round(((sum / n) * 8) / q[0]) : 0;
        const spread = n ? Math.min(15, bitLen(Math.round(((hi - lo) * 8) / q[0]))) : 15;
        dcm.ctx[0] = spread * 2 + cls;
        dcm.ctx[1] = (spread * 12 + Math.min(11, bitLen(Math.abs(lastDcErr)))) * 2 + cls;
        dcm.ctx[2] = (bucket(nz) * 12 + Math.min(11, spread)) * 2 + cls;
        lastDcErr = dcm.code(ent, spread * 2 + cls, dcTrue - pred);
        const dc = pred + lastDcErr;
        a[off] = dc;
        const flat = (dc * q[0]) / 8;
        for (let i = 0; i < 8; i++) {
          bottom[bi * 16 + i] = pix[48 + i] + flat;
          bottom[bi * 16 + 8 + i] = pix[56 + i] + flat;
          right[bi * 16 + i] = pix[i * 8 + 6] + flat;
          right[bi * 16 + 8 + i] = pix[i * 8 + 7] + flat;
        }
      }
      onProgress?.((ci + by / bh) / st.comps.length);
    }
  });
}

const allocate = (st: State) => st.comps.map((c) => new Int16Array(c.bw * c.bh * 64));
const totalBlocks = (st: State) => st.comps.reduce((s, c) => s + c.bw * c.bh, 0);

/** Returns null when the file cannot be reproduced exactly (the caller then uses another method). */
export function jpegxEncode(data: Uint8Array, onProgress?: (f: number) => void): Uint8Array | null {
  try {
    const st = newState();
    const headers: Uint8Array[] = [];
    let scan = readHeader(data, 0, st);
    if (!scan || totalBlocks(st) > 1 << 22) return null;
    const coefs = allocate(st);
    let from = 0;
    let pad = -1;
    let end = 0;
    while (scan) {
      headers.push(data.subarray(from, scan.start));
      end = decodeScan(data, st, scan, coefs);
      const original = data.subarray(scan.start, end);
      // the writer must reproduce the original scan exactly (libjpeg pads with ones)
      let ok = false;
      for (const p of pad < 0 ? [1, 0] : [pad])
        if (bytesEqual(encodeScan(st, scan, coefs, p), original)) {
          pad = p;
          ok = true;
          break;
        }
      if (!ok) return null;
      from = end;
      if (headers.length > 500) return null;
      scan = readHeader(data, end, st);
    }
    const w = new ByteWriter(data.length);
    w.byte(pad);
    w.varint(headers.length);
    for (const h of headers) {
      w.varint(h.length);
      w.bytes(h);
    }
    w.varint(data.length - end);
    w.bytes(data.subarray(end));
    const ent = Ent.encoder(data.length);
    codeCoefs(ent, st, coefs.map((c) => c.slice()), onProgress);
    w.bytes(ent.finish());
    return w.result();
  } catch (e) {
    if (e instanceof NovaError) return null;
    throw e;
  }
}

export function jpegxDecode(payload: Uint8Array, n: number, onProgress?: (f: number) => void): Uint8Array {
  const r = new ByteReader(payload);
  const pad = r.byte();
  const count = r.varint();
  if (count < 1 || count > 500) throw new NovaError("Corrupt NOVA-JPEG header");
  const headers: Uint8Array[] = [];
  for (let i = 0; i < count; i++) headers.push(r.bytes(r.varint()));
  const trailer = r.bytes(r.varint());

  const st = newState();
  const scans: { scan: Scan; snapshot: State }[] = [];
  headers.forEach((h, i) => {
    const scan = readHeader(h, 0, st, i === 0);
    if (!scan) throw new NovaError("Corrupt NOVA-JPEG header");
    scans.push({ scan, snapshot: { ...st, dc: st.dc.slice(), ac: st.ac.slice() } });
  });
  if (totalBlocks(st) > 1 << 22) throw new NovaError("Corrupt NOVA-JPEG header");
  const coefs = allocate(st);
  codeCoefs(Ent.decoder(payload.subarray(r.pos)), st, coefs, onProgress);

  const out = new ByteWriter(n);
  scans.forEach(({ scan, snapshot }, i) => {
    out.bytes(headers[i]);
    out.bytes(encodeScan(snapshot, scan, coefs, pad));
  });
  out.bytes(trailer);
  return out.result();
}

/**
 * NOVA v0.3 - lossless JPEG recompression.
 *
 * A JPEG is already entropy coded (Huffman), so generic compressors gain ~0 %. NOVA instead:
 *   1. parses the baseline JPEG and decodes the Huffman scan into quantised DCT coefficients,
 *   2. proves the scan can be rebuilt bit-for-bit from those coefficients (otherwise: give up),
 *   3. codes the coefficients with a context-modelled binary range coder that conditions on the
 *      neighbouring blocks (above / left), the coefficient position and the already coded values,
 *   4. keeps the JPEG header and trailer bytes verbatim.
 * Decoding reverses step 3 and re-runs the original Huffman encoder, yielding the identical file.
 *
 * Supported: baseline / extended-sequential 8-bit Huffman JPEG, interleaved single scan, restart
 * markers, any sampling. Progressive, arithmetic, 12-bit and multi-scan files are left untouched.
 */
import { type BitCoder, DecCoder, EncCoder, Model, codeTree } from "./coder";
import { ByteReader, ByteWriter, NovaError } from "./util";

interface HuffTable {
  counts: Uint8Array;
  symbols: Uint8Array;
  lut: Uint16Array; // 16-bit peek -> (len << 8) | symbol
  code: Uint16Array; // symbol -> code
  len: Uint8Array; // symbol -> length (0 = absent)
}

interface Comp {
  id: number;
  h: number;
  v: number;
  dc: number;
  ac: number;
  bw: number; // blocks per row (padded to whole MCUs)
  bh: number;
}

interface Layout {
  width: number;
  height: number;
  comps: Comp[];
  mcusX: number;
  mcusY: number;
  restart: number;
  dcTables: (HuffTable | null)[];
  acTables: (HuffTable | null)[];
  scanStart: number;
}

const ZZ_CLASS = 8;

// natural (row-major) index of each zig-zag position
const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15,
  23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];
// zig-zag positions of the in-block left / upper neighbours (-1 when on the edge)
const IB_LEFT = new Int8Array(64).fill(-1);
const IB_UP = new Int8Array(64).fill(-1);
(() => {
  const inv = new Int8Array(64);
  for (let k = 0; k < 64; k++) inv[ZIGZAG[k]] = k;
  for (let k = 1; k < 64; k++) {
    const nat = ZIGZAG[k];
    if ((nat & 7) > 0) IB_LEFT[k] = inv[nat - 1];
    if (nat >> 3 > 0) IB_UP[k] = inv[nat - 8];
  }
})();

function buildHuff(counts: Uint8Array, symbols: Uint8Array): HuffTable {
  const lut = new Uint16Array(65536);
  const code = new Uint16Array(256);
  const len = new Uint8Array(256);
  let c = 0;
  let k = 0;
  for (let l = 1; l <= 16; l++) {
    for (let i = 0; i < counts[l - 1]; i++) {
      if (k >= symbols.length) throw new NovaError("bad huffman table");
      const sym = symbols[k++];
      if (c >= 1 << l) throw new NovaError("bad huffman table");
      code[sym] = c;
      len[sym] = l;
      const lo = c << (16 - l);
      lut.fill((l << 8) | sym, lo, lo + (1 << (16 - l)));
      c++;
    }
    c <<= 1;
  }
  return { counts, symbols, lut, code, len };
}

/** Parse markers up to and including the first SOS header. Returns null for unsupported files. */
function parseHeader(d: Uint8Array): Layout | null {
  if (d.length < 4 || d[0] !== 0xff || d[1] !== 0xd8) return null;
  const dcTables: (HuffTable | null)[] = [null, null, null, null];
  const acTables: (HuffTable | null)[] = [null, null, null, null];
  let restart = 0;
  let width = 0;
  let height = 0;
  let frame: { id: number; h: number; v: number }[] | null = null;
  let pos = 2;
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
    if (len < 2 || end > d.length) return null;
    if (marker === 0xc0 || marker === 0xc1) {
      if (d[seg] !== 8) return null;
      height = (d[seg + 1] << 8) | d[seg + 2];
      width = (d[seg + 3] << 8) | d[seg + 4];
      const nc = d[seg + 5];
      if (!width || !height || nc < 1 || nc > 4 || len < 8 + nc * 3) return null;
      frame = [];
      for (let i = 0; i < nc; i++) {
        const o = seg + 6 + i * 3;
        const h = d[o + 1] >> 4;
        const v = d[o + 1] & 15;
        if (h < 1 || h > 4 || v < 1 || v > 4) return null;
        frame.push({ id: d[o], h, v });
      }
    } else if (marker === 0xc2 || (marker >= 0xc3 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)) {
      return null; // progressive / lossless / arithmetic
    } else if (marker === 0xc4) {
      let p = seg;
      while (p < end) {
        const tc = d[p] >> 4;
        const th = d[p] & 15;
        if (tc > 1 || th > 3) return null;
        const counts = d.slice(p + 1, p + 17);
        let total = 0;
        for (let i = 0; i < 16; i++) total += counts[i];
        if (total > 256 || p + 17 + total > end) return null;
        const t = buildHuff(counts, d.slice(p + 17, p + 17 + total));
        (tc === 0 ? dcTables : acTables)[th] = t;
        p += 17 + total;
      }
    } else if (marker === 0xdd) {
      restart = (d[seg] << 8) | d[seg + 1];
    } else if (marker === 0xda) {
      if (!frame) return null;
      const ns = d[seg];
      if (ns !== frame.length || len !== 6 + 2 * ns) return null;
      const comps: Comp[] = [];
      let maxH = 1;
      let maxV = 1;
      for (const f of frame) {
        maxH = Math.max(maxH, f.h);
        maxV = Math.max(maxV, f.v);
      }
      if (ns === 1) maxH = maxV = 1;
      const mcusX = Math.ceil(width / (8 * (ns === 1 ? 1 : maxH)));
      const mcusY = Math.ceil(height / (8 * (ns === 1 ? 1 : maxV)));
      for (let i = 0; i < ns; i++) {
        const cid = d[seg + 1 + i * 2];
        const tbl = d[seg + 2 + i * 2];
        const f = frame[i];
        if (f.id !== cid) return null; // scan must list components in frame order
        const h = ns === 1 ? 1 : f.h;
        const v = ns === 1 ? 1 : f.v;
        comps.push({ id: cid, h, v, dc: tbl >> 4, ac: tbl & 15, bw: mcusX * h, bh: mcusY * v });
      }
      const ss = d[seg + 1 + ns * 2];
      const se = d[seg + 2 + ns * 2];
      const a = d[seg + 3 + ns * 2];
      if (ss !== 0 || se !== 63 || a !== 0) return null;
      for (const c of comps) if (c.dc > 3 || c.ac > 3 || !dcTables[c.dc] || !acTables[c.ac]) return null;
      if (mcusX * mcusY * comps.reduce((s, c) => s + c.h * c.v, 0) > 1 << 24) return null;
      return { width, height, comps, mcusX, mcusY, restart, dcTables, acTables, scanStart: end };
    }
    pos = end;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Huffman scan decode / encode
// ---------------------------------------------------------------------------
class BitReader {
  private pos = 0;
  private acc = 0;
  private n = 0;
  constructor(private readonly buf: Uint8Array) {}
  private fill() {
    while (this.n <= 24) {
      const b = this.pos < this.buf.length ? this.buf[this.pos] : 0;
      this.pos++;
      this.acc = ((this.acc << 8) | b) >>> 0;
      this.n += 8;
    }
  }
  peek16(): number {
    if (this.n < 16) this.fill();
    return (this.acc >>> (this.n - 16)) & 0xffff;
  }
  skip(k: number) {
    this.n -= k;
  }
  bits(k: number): number {
    if (k === 0) return 0;
    if (this.n < k) this.fill();
    const v = (this.acc >>> (this.n - k)) & ((1 << k) - 1);
    this.n -= k;
    return v;
  }
  get overrun(): boolean {
    return this.pos - (this.n >> 3) > this.buf.length + 4;
  }
}

class BitWriter {
  buf: Uint8Array;
  pos = 0;
  private acc = 0;
  private n = 0;
  constructor(cap: number) {
    this.buf = new Uint8Array(Math.max(1024, cap));
  }
  private put(b: number) {
    if (this.pos + 2 > this.buf.length) {
      const nb = new Uint8Array(this.buf.length * 2);
      nb.set(this.buf);
      this.buf = nb;
    }
    this.buf[this.pos++] = b;
    if (b === 0xff) this.buf[this.pos++] = 0;
  }
  write(code: number, len: number) {
    if (len === 0) return;
    this.acc = ((this.acc << len) | (code & ((1 << len) - 1))) >>> 0;
    this.n += len;
    while (this.n >= 8) {
      this.put((this.acc >>> (this.n - 8)) & 255);
      this.n -= 8;
    }
    this.acc &= this.n ? (1 << this.n) - 1 : 0;
  }
  /** pad to a byte boundary with 1 bits and (optionally) emit a raw marker */
  flush(marker?: number) {
    if (this.n > 0) this.write(0xff, 8 - this.n);
    if (marker !== undefined) {
      if (this.pos + 2 > this.buf.length) {
        const nb = new Uint8Array(this.buf.length * 2);
        nb.set(this.buf);
        this.buf = nb;
      }
      this.buf[this.pos++] = 0xff;
      this.buf[this.pos++] = marker;
    }
  }
  result(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

/** Splits the entropy-coded data into unstuffed restart segments; returns the tail start offset. */
function splitScan(d: Uint8Array, start: number): { segments: Uint8Array[]; tailStart: number } | null {
  const segments: Uint8Array[] = [];
  let cur = new Uint8Array(Math.max(1024, (d.length - start) >> 1));
  let cl = 0;
  let i = start;
  let tailStart = -1;
  while (i < d.length) {
    const b = d[i];
    if (b !== 0xff) {
      if (cl >= cur.length) {
        const nb = new Uint8Array(cur.length * 2);
        nb.set(cur);
        cur = nb;
      }
      cur[cl++] = b;
      i++;
      continue;
    }
    const m = d[i + 1];
    if (m === 0x00) {
      if (cl >= cur.length) {
        const nb = new Uint8Array(cur.length * 2);
        nb.set(cur);
        cur = nb;
      }
      cur[cl++] = 0xff;
      i += 2;
    } else if (m >= 0xd0 && m <= 0xd7) {
      segments.push(cur.slice(0, cl));
      cl = 0;
      i += 2;
    } else {
      tailStart = i;
      break;
    }
  }
  if (tailStart < 0) return null;
  segments.push(cur.slice(0, cl));
  // the trailer must begin with EOI (single scan only)
  if (d[tailStart] !== 0xff || d[tailStart + 1] !== 0xd9) return null;
  return { segments, tailStart };
}

function decodeScan(L: Layout, segments: Uint8Array[]): Int16Array[] | null {
  const coefs = L.comps.map((c) => new Int16Array(c.bw * c.bh * 64));
  const pred = new Int32Array(L.comps.length);
  let seg = 0;
  let br = new BitReader(segments[0]);
  let count = 0;
  const total = L.mcusX * L.mcusY;
  const single = L.comps.length === 1;
  for (let my = 0; my < L.mcusY; my++) {
    for (let mx = 0; mx < L.mcusX; mx++) {
      if (L.restart && count > 0 && count % L.restart === 0) {
        seg++;
        if (seg >= segments.length) return null;
        br = new BitReader(segments[seg]);
        pred.fill(0);
      }
      for (let ci = 0; ci < L.comps.length; ci++) {
        const c = L.comps[ci];
        const dct = L.dcTables[c.dc]!;
        const act = L.acTables[c.ac]!;
        const arr = coefs[ci];
        for (let v = 0; v < c.v; v++) {
          for (let h = 0; h < c.h; h++) {
            const off = ((my * c.v + v) * c.bw + mx * c.h + h) * 64;
            // DC
            let e = dct.lut[br.peek16()];
            if (!e) return null;
            br.skip(e >> 8);
            const s = e & 255;
            if (s > 11) return null;
            let diff = 0;
            if (s) {
              diff = br.bits(s);
              if (diff < 1 << (s - 1)) diff -= (1 << s) - 1;
            }
            pred[ci] += diff;
            if (pred[ci] > 32767 || pred[ci] < -32768) return null;
            arr[off] = pred[ci];
            // AC
            let k = 1;
            while (k < 64) {
              e = act.lut[br.peek16()];
              if (!e) return null;
              br.skip(e >> 8);
              const rs = e & 255;
              const r = rs >> 4;
              const sz = rs & 15;
              if (sz === 0) {
                if (r === 15) {
                  k += 16;
                  continue;
                }
                break;
              }
              k += r;
              if (k > 63 || sz > 14) return null;
              let val = br.bits(sz);
              if (val < 1 << (sz - 1)) val -= (1 << sz) - 1;
              arr[off + k] = val;
              k++;
            }
            if (k > 64 && false) return null;
          }
        }
      }
      count++;
      if (br.overrun) return null;
    }
  }
  void total;
  void single;
  return seg === segments.length - 1 ? coefs : null;
}

function bitLen(v: number): number {
  return v === 0 ? 0 : 32 - Math.clz32(v);
}

function encodeScan(L: Layout, coefs: Int16Array[]): Uint8Array | null {
  const bw = new BitWriter(coefs.reduce((s, a) => s + a.length, 0) >> 2);
  const pred = new Int32Array(L.comps.length);
  let count = 0;
  let rst = 0;
  for (let my = 0; my < L.mcusY; my++) {
    for (let mx = 0; mx < L.mcusX; mx++) {
      if (L.restart && count > 0 && count % L.restart === 0) {
        bw.flush(0xd0 + (rst++ & 7));
        pred.fill(0);
      }
      for (let ci = 0; ci < L.comps.length; ci++) {
        const c = L.comps[ci];
        const dct = L.dcTables[c.dc]!;
        const act = L.acTables[c.ac]!;
        const arr = coefs[ci];
        for (let v = 0; v < c.v; v++) {
          for (let h = 0; h < c.h; h++) {
            const off = ((my * c.v + v) * c.bw + mx * c.h + h) * 64;
            const diff = arr[off] - pred[ci];
            pred[ci] = arr[off];
            const mag = Math.abs(diff);
            const s = bitLen(mag);
            if (!dct.len[s]) return null;
            bw.write(dct.code[s], dct.len[s]);
            if (s) bw.write(diff < 0 ? diff - 1 : diff, s);
            let run = 0;
            let last = 63;
            while (last > 0 && arr[off + last] === 0) last--;
            for (let k = 1; k <= last; k++) {
              const val = arr[off + k];
              if (val === 0) {
                run++;
                continue;
              }
              while (run > 15) {
                if (!act.len[0xf0]) return null;
                bw.write(act.code[0xf0], act.len[0xf0]);
                run -= 16;
              }
              const sz = bitLen(Math.abs(val));
              const sym = (run << 4) | sz;
              if (!act.len[sym]) return null;
              bw.write(act.code[sym], act.len[sym]);
              bw.write(val < 0 ? val - 1 : val, sz);
              run = 0;
            }
            if (last < 63) {
              if (!act.len[0]) return null;
              bw.write(act.code[0], act.len[0]);
            }
          }
        }
      }
      count++;
    }
  }
  bw.flush();
  return bw.result();
}

// ---------------------------------------------------------------------------
// Coefficient model
// ---------------------------------------------------------------------------
class CoefModel {
  eob = new Model(2 * 64 * 64);
  zero = new Model(2 * 64 * 6 * 4);
  nb = new Model(2 * ZZ_CLASS * 6 * 16);
  mant = new Model(2 * 16 * 16);
  sign = new Model(2 * 64 * 9);
  dcZero = new Model(2 * 8);
  dcSign = new Model(2 * 3);
  dcNb = new Model(2 * 8 * 16);
  dcMant = new Model(2 * 16 * 16);
}

function kBucket(k: number): number {
  return k <= 3 ? k - 1 : k <= 5 ? 3 : k <= 9 ? 4 : k <= 17 ? 5 : k <= 33 ? 6 : 7;
}
function nbBucket(s: number): number {
  return s <= 2 ? s : s <= 4 ? 3 : s <= 8 ? 4 : 5;
}
const sgn3 = (v: number) => (v === 0 ? 0 : v > 0 ? 1 : 2);

/** magnitude >= 1: unary bit-length, then mantissa bits */
function codeMag(c: BitCoder, nbM: Model, nbBase: number, mantM: Model, mantBase: number, m: number): number {
  const nb = bitLen(m);
  let len = 1;
  while (len < 15 && c.bit(nbM, nbBase + len, nb > len ? 1 : 0)) len++;
  let mag = 1;
  for (let i = len - 2; i >= 0; i--) mag = mag * 2 + c.bit(mantM, mantBase + len * 16 + i, (m >>> i) & 1);
  return mag;
}

function codeCoefs(c: BitCoder, L: Layout, coefs: Int16Array[]) {
  const M = new CoefModel();
  for (let ci = 0; ci < L.comps.length; ci++) {
    const comp = L.comps[ci];
    const cls = ci === 0 ? 0 : 1;
    const arr = coefs[ci];
    const bw = comp.bw;
    const eobs = new Uint8Array(bw * comp.bh);
    for (let by = 0; by < comp.bh; by++) {
      for (let bx = 0; bx < bw; bx++) {
        const bi = by * bw + bx;
        const off = bi * 64;
        const aOff = by > 0 ? (bi - bw) * 64 : -1;
        const lOff = bx > 0 ? (bi - 1) * 64 : -1;

        // ---- DC ----
        const dcA = aOff >= 0 ? arr[aOff] : 0;
        const dcL = lOff >= 0 ? arr[lOff] : 0;
        const pred = aOff >= 0 && lOff >= 0 ? (dcA + dcL) >> 1 : aOff >= 0 ? dcA : lOff >= 0 ? dcL : 0;
        const spread = aOff >= 0 && lOff >= 0 ? Math.min(7, bitLen(Math.abs(dcA - dcL))) : 7;
        const diffIn = arr[off] - pred;
        let diff = 0;
        if (c.bit(M.dcZero, cls * 8 + spread, diffIn !== 0 ? 1 : 0)) {
          const neg = c.bit(M.dcSign, cls * 3 + (aOff >= 0 && lOff >= 0 ? (dcA > dcL ? 1 : dcA < dcL ? 2 : 0) : 0), diffIn < 0 ? 1 : 0);
          const mag = codeMag(c, M.dcNb, (cls * 8 + spread) * 16, M.dcMant, cls * 256, Math.abs(diffIn));
          diff = neg ? -mag : mag;
        }
        arr[off] = pred + diff;

        // ---- AC: position of the last non-zero coefficient ----
        let eobIn = 0;
        for (let k = 63; k > 0; k--)
          if (arr[off + k] !== 0) {
            eobIn = k;
            break;
          }
        const eA = aOff >= 0 ? eobs[bi - bw] : -1;
        const eL = lOff >= 0 ? eobs[bi - 1] : -1;
        const fa = eA >= 0 ? bitLen(eA) : eL >= 0 ? bitLen(eL) : 0;
        const fl = eL >= 0 ? bitLen(eL) : eA >= 0 ? bitLen(eA) : 0;
        const eob = codeTree(c, M.eob, (cls * 64 + fa * 7 + fl) * 64, 6, eobIn);
        eobs[bi] = eob;

        // ---- AC coefficients ----
        for (let k = 1; k <= eob; k++) {
          const a = aOff >= 0 ? arr[aOff + k] : 0;
          const l = lOff >= 0 ? arr[lOff + k] : 0;
          let s = Math.abs(a) + Math.abs(l);
          if (aOff < 0) s = 2 * Math.abs(l);
          else if (lOff < 0) s = 2 * Math.abs(a);
          const il = IB_LEFT[k] >= 0 ? Math.abs(arr[off + IB_LEFT[k]]) : 0;
          const iu = IB_UP[k] >= 0 ? Math.abs(arr[off + IB_UP[k]]) : 0;
          const ib = il + iu;
          const nbk = nbBucket(s);
          const nbAll = nbBucket(s + ib * 2);
          const kb = kBucket(k);
          const vIn = arr[off + k];
          let v: number;
          let nonzero = 1;
          if (k < eob) {
            nonzero = c.bit(M.zero, ((cls * 64 + k) * 6 + nbk) * 4 + Math.min(3, ib), vIn !== 0 ? 1 : 0);
          }
          if (!nonzero) {
            v = 0;
          } else {
            const mag = codeMag(c, M.nb, ((cls * ZZ_CLASS + kb) * 6 + nbAll) * 16, M.mant, cls * 256, Math.abs(vIn));
            const neg = c.bit(M.sign, (cls * 64 + k) * 9 + sgn3(a) * 3 + sgn3(l), vIn < 0 ? 1 : 0);
            v = neg ? -mag : mag;
          }
          arr[off + k] = v;
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
export function jpegEncode(data: Uint8Array): Uint8Array | null {
  try {
    const L = parseHeader(data);
    if (!L) return null;
    const sp = splitScan(data, L.scanStart);
    if (!sp) return null;
    const coefs = decodeScan(L, sp.segments);
    if (!coefs) return null;
    const rebuilt = encodeScan(L, coefs);
    if (!rebuilt || rebuilt.length !== sp.tailStart - L.scanStart) return null;
    for (let i = 0; i < rebuilt.length; i++) if (rebuilt[i] !== data[L.scanStart + i]) return null;

    const enc = new EncCoder(data.length >> 1);
    codeCoefs(enc, L, coefs);
    const body = enc.finish();
    const w = new ByteWriter(body.length + L.scanStart + 64);
    w.varint(L.scanStart);
    w.bytes(data.subarray(0, L.scanStart));
    w.varint(data.length - sp.tailStart);
    w.bytes(data.subarray(sp.tailStart));
    w.bytes(body);
    return w.result();
  } catch {
    return null;
  }
}

export function jpegDecode(payload: Uint8Array, originalLength: number): Uint8Array {
  const r = new ByteReader(payload);
  const header = r.bytes(r.varint());
  const tail = r.bytes(r.varint());
  const L = parseHeader(header);
  if (!L || L.scanStart !== header.length) throw new NovaError("Corrupt JPEG archive header");
  const coefs = L.comps.map((c) => new Int16Array(c.bw * c.bh * 64));
  codeCoefs(new DecCoder(payload.subarray(r.pos)), L, coefs);
  const scan = encodeScan(L, coefs);
  if (!scan) throw new NovaError("Corrupt JPEG coefficient stream");
  const out = new Uint8Array(header.length + scan.length + tail.length);
  out.set(header, 0);
  out.set(scan, header.length);
  out.set(tail, header.length + scan.length);
  if (out.length !== originalLength) throw new NovaError("JPEG reconstruction length mismatch");
  return out;
}

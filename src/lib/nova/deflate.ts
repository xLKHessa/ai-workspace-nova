/**
 * NOVA v0.4 - reversible DEFLATE modelling (written from scratch).
 *
 * PNG, ZIP, DOCX, gzip and PDF all hide their data behind DEFLATE, which no compressor can shrink
 * directly. NOVA inflates the stream while recording every encoder decision, then stores those
 * decisions as "did the encoder do what a reference match finder would do?" - usually a tiny
 * fraction of a bit each. Given the plain data and that record, the original stream is rebuilt
 * bit for bit.
 */
import { Ent, ResidualCoder } from "./mix";
import { ByteReader, ByteWriter, NovaError } from "./util";

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface Block {
  type: number;
  final: number;
  /** dynamic blocks: the raw code description, kept verbatim as (value, bit count) pairs */
  header: number[];
  litLens: Uint8Array;
  distLens: Uint8Array;
  /** stored blocks: alignment padding bits and length */
  pad: number;
  /** number of tokens (or stored bytes) */
  count: number;
}

export interface Inflated {
  data: Uint8Array;
  /** compressed bytes consumed */
  used: number;
  blocks: Block[];
  /** token: 0 = literal, otherwise len * 65536 + (dist - 1); 259 flag marks the long form of 258 */
  tokens: number[];
  /** unused bits of the final byte */
  tail: number;
}

class Bits {
  pos = 0;
  private acc = 0;
  private n = 0;
  constructor(private readonly buf: Uint8Array) {}
  read(k: number): number {
    while (this.n < k) {
      if (this.pos >= this.buf.length) throw new NovaError("deflate: truncated");
      this.acc |= this.buf[this.pos++] << this.n;
      this.n += 8;
    }
    const v = this.acc & ((1 << k) - 1);
    this.acc >>>= k;
    this.n -= k;
    return v;
  }
  get pending() {
    return this.n;
  }
}

interface Huff {
  count: Int32Array;
  symbol: Int32Array;
}

function huff(lens: ArrayLike<number>): Huff {
  const count = new Int32Array(16);
  for (let i = 0; i < lens.length; i++) count[lens[i]]++;
  count[0] = 0;
  const offs = new Int32Array(16);
  for (let l = 1; l < 16; l++) offs[l] = offs[l - 1] + count[l - 1];
  const symbol = new Int32Array(lens.length);
  for (let i = 0; i < lens.length; i++) if (lens[i]) symbol[offs[lens[i]]++] = i;
  return { count, symbol };
}

function decodeSym(b: Bits, h: Huff): number {
  let code = 0;
  let first = 0;
  let index = 0;
  for (let l = 1; l < 16; l++) {
    code |= b.read(1);
    const c = h.count[l];
    if (code - first < c) return h.symbol[index + code - first];
    index += c;
    first = (first + c) << 1;
    code <<= 1;
  }
  throw new NovaError("deflate: bad code");
}

const FIXED_LIT = new Uint8Array(288).map((_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8));
const FIXED_DIST = new Uint8Array(30).fill(5);

export function inflate(src: Uint8Array, maxOut = 1 << 28): Inflated {
  const b = new Bits(src);
  let out = new Uint8Array(Math.max(1024, Math.min(maxOut, src.length * 4)));
  let o = 0;
  const push = (v: number) => {
    if (o >= out.length) {
      if (o >= maxOut) throw new NovaError("deflate: too large");
      const nb = new Uint8Array(Math.min(maxOut, out.length * 2));
      nb.set(out);
      out = nb;
    }
    out[o++] = v;
  };
  const blocks: Block[] = [];
  const tokens: number[] = [];
  let final = 0;
  while (!final) {
    final = b.read(1);
    const type = b.read(2);
    const blk: Block = { type, final, header: [], litLens: FIXED_LIT, distLens: FIXED_DIST, pad: 0, count: 0 };
    blocks.push(blk);
    if (type === 3) throw new NovaError("deflate: bad block");
    if (type === 0) {
      blk.pad = b.read(b.pending & 7);
      const len = b.read(16);
      if (b.read(16) !== (len ^ 0xffff)) throw new NovaError("deflate: bad stored block");
      for (let i = 0; i < len; i++) push(b.read(8));
      blk.count = len;
      continue;
    }
    if (type === 2) {
      const h = (k: number) => {
        const v = b.read(k);
        blk.header.push(v, k);
        return v;
      };
      const nl = h(5) + 257;
      const nd = h(5) + 1;
      const nc = h(4) + 4;
      const cl = new Uint8Array(19);
      for (let i = 0; i < nc; i++) cl[CL_ORDER[i]] = h(3);
      const clh = huff(cl);
      const codes = canonical(cl);
      const lens = new Uint8Array(nl + nd);
      for (let i = 0; i < nl + nd; ) {
        const s = decodeSym(b, clh);
        blk.header.push(codes[s], cl[s]);
        if (s < 16) lens[i++] = s;
        else {
          let rep = s === 16 ? 3 + h(2) : s === 17 ? 3 + h(3) : 11 + h(7);
          const v = s === 16 ? lens[i - 1] : 0;
          if ((s === 16 && i === 0) || i + rep > nl + nd) throw new NovaError("deflate: bad lengths");
          while (rep--) lens[i++] = v;
        }
      }
      blk.litLens = lens.slice(0, nl);
      blk.distLens = lens.slice(nl);
    }
    const lh = huff(blk.litLens);
    const dh = huff(blk.distLens);
    for (;;) {
      const s = decodeSym(b, lh);
      if (s === 256) break;
      if (s < 256) {
        push(s);
        tokens.push(0);
      } else {
        const li = s - 257;
        if (li > 28) throw new NovaError("deflate: bad length");
        let len = LEN_BASE[li] + b.read(LEN_EXTRA[li]);
        const di = decodeSym(b, dh);
        if (di > 29) throw new NovaError("deflate: bad distance");
        const dist = DIST_BASE[di] + b.read(DIST_EXTRA[di]);
        if (dist > o) throw new NovaError("deflate: distance too far");
        for (let i = 0; i < len; i++) push(out[o - dist]);
        if (len === 258 && li === 27) len = 259;
        tokens.push(len * 65536 + dist - 1);
      }
      blk.count++;
    }
  }
  const tail = b.read(b.pending & 7);
  return { data: out.subarray(0, o), used: b.pos - (b.pending >> 3), blocks, tokens, tail };
}

/** Canonical codes, already bit-reversed for DEFLATE's LSB-first order. */
function canonical(lens: ArrayLike<number>): Int32Array {
  const count = new Int32Array(16);
  for (let i = 0; i < lens.length; i++) count[lens[i]]++;
  count[0] = 0;
  const next = new Int32Array(16);
  for (let l = 1, c = 0; l < 16; l++) next[l] = c = (c + count[l - 1]) << 1;
  const codes = new Int32Array(lens.length);
  for (let i = 0; i < lens.length; i++) {
    let c = next[lens[i]]++;
    let r = 0;
    for (let k = 0; k < lens[i]; k++, c >>= 1) r = (r << 1) | (c & 1);
    codes[i] = r;
  }
  return codes;
}

export function deflateReplay(data: Uint8Array, blocks: Block[], tokens: ArrayLike<number>, tail: number): Uint8Array {
  const out = new ByteWriter((data.length >> 1) + 64);
  let acc = 0;
  let n = 0;
  const put = (v: number, k: number) => {
    acc |= v << n;
    n += k;
    while (n >= 8) {
      out.byte(acc & 255);
      acc >>>= 8;
      n -= 8;
    }
  };
  let o = 0;
  let t = 0;
  for (const blk of blocks) {
    put(blk.final, 1);
    put(blk.type, 2);
    if (blk.type === 0) {
      if (n & 7) put(blk.pad, 8 - (n & 7));
      put(blk.count, 16);
      put(blk.count ^ 0xffff, 16);
      for (let i = 0; i < blk.count; i++) put(data[o++], 8);
      continue;
    }
    for (let i = 0; i < blk.header.length; i += 2) put(blk.header[i], blk.header[i + 1]);
    const lc = canonical(blk.litLens);
    const dc = canonical(blk.distLens);
    for (let i = 0; i < blk.count; i++) {
      const tk = tokens[t++];
      if (!tk) {
        const s = data[o++];
        put(lc[s], blk.litLens[s]);
        continue;
      }
      let len = Math.floor(tk / 65536);
      const dist = (tk % 65536) + 1;
      let li = 28;
      if (len === 259) {
        len = 258;
        li = 27;
      } else while (LEN_BASE[li] > len) li--;
      put(lc[257 + li], blk.litLens[257 + li]);
      put(len - LEN_BASE[li], LEN_EXTRA[li]);
      let di = 29;
      while (DIST_BASE[di] > dist) di--;
      put(dc[di], blk.distLens[di]);
      put(dist - DIST_BASE[di], DIST_EXTRA[di]);
      o += len;
    }
    put(lc[256], blk.litLens[256]);
  }
  if (n & 7) put(tail, 8 - (n & 7));
  return out.result();
}

// ---------------------------------------------------------------------------
// Token prediction
// ---------------------------------------------------------------------------
class Matcher {
  private readonly head = new Int32Array(1 << 15).fill(-1);
  private readonly prev = new Int32Array(1 << 15);
  private next = 0;
  len = 0;
  dist = 0;
  constructor(private readonly d: Uint8Array, private readonly chain: number) {}
  private hash(i: number) {
    return ((this.d[i] << 10) ^ (this.d[i + 1] << 5) ^ this.d[i + 2]) & 0x7fff;
  }
  /** longest (nearest) match at position p, as zlib would see it */
  find(p: number) {
    const d = this.d;
    const n = d.length;
    for (; this.next < p; this.next++) {
      if (this.next + 2 < n) {
        const h = this.hash(this.next);
        this.prev[this.next & 0x7fff] = this.head[h];
        this.head[h] = this.next;
      }
    }
    this.len = 0;
    this.dist = 0;
    if (p + 2 >= n) return;
    const max = Math.min(258, n - p);
    let c = this.head[this.hash(p)];
    let steps = this.chain;
    let best = 2;
    while (c >= 0 && c < p && p - c <= 32768 && steps-- > 0) {
      if (d[c + best] === d[p + best]) {
        let l = 0;
        while (l < max && d[c + l] === d[p + l]) l++;
        if (l > best) {
          best = l;
          this.len = l;
          this.dist = p - c;
          if (l >= max) break;
        }
      }
      const q = this.prev[c & 0x7fff];
      if (q >= c) break;
      c = q;
    }
    if (this.len === 3 && this.dist > 4096) this.len = this.dist = 0;
  }
}

const CHAINS = [4, 32, 256, 4096];

function codeTokens(ent: Ent, data: Uint8Array, tokens: number[], blocks: Block[], chain: number) {
  const flags = new ResidualCoder([64, 1024], 4);
  const nums = new ResidualCoder([64], 4);
  const m = new Matcher(data, chain);
  const look = new Matcher(data, chain);
  let o = 0;
  let t = 0;
  let prevMatch = 0;
  const yes = (kind: number, ctx: number, fine: number, v: boolean) => {
    flags.ctx[0] = kind * 16 + ctx;
    flags.ctx[1] = kind * 256 + fine;
    return flags.code(ent, kind, v ? 1 : 0) !== 0;
  };
  const num = (kind: number, v: number) => {
    nums.ctx[0] = kind;
    return nums.code(ent, kind, v);
  };
  for (const blk of blocks) {
    if (blk.type === 0) {
      o += blk.count;
      continue;
    }
    for (let i = 0; i < blk.count; i++, t++) {
      const tk = ent.decoding ? 0 : tokens[t];
      const len = Math.floor(tk / 65536);
      const real = len === 259 ? 258 : len;
      m.find(o);
      let lazy = 0;
      if (m.len >= 3) {
        look.find(o + 1);
        lazy = look.len > m.len ? 1 : 0;
      }
      const bucket = m.len < 3 ? 0 : m.len < 12 ? m.len - 2 : Math.min(15, 7 + (32 - Math.clz32(m.len)));
      const isMatch = yes(0, (m.len >= 3 ? 1 : 0) + lazy * 2 + prevMatch * 4, bucket * 8 + lazy * 2 + prevMatch, len > 0);
      prevMatch = isMatch ? 1 : 0;
      if (!isMatch) {
        if (!ent.decoding) o++;
        else {
          tokens[t] = 0;
          o++;
        }
        continue;
      }
      let outLen = m.len;
      if (!yes(1, bucket, bucket, m.len >= 3 && real === m.len)) outLen = num(1, real - m.len) + m.len;
      let outDist = m.dist;
      const dist = (tk % 65536) + 1;
      if (!yes(2, bucket, bucket + (outLen === m.len ? 8 : 0), m.dist > 0 && dist === m.dist)) outDist = num(2, dist - 1) + 1;
      let long = 0;
      if (outLen === 258) long = yes(3, 0, 0, len === 259) ? 1 : 0;
      if (outLen < 3 || outLen > 258 || outDist < 1 || outDist > 32768 || outDist > o) throw new NovaError("Corrupt deflate record");
      if (ent.decoding) tokens[t] = (outLen + long) * 65536 + outDist - 1;
      o += outLen;
    }
  }
}

/** Recover the code lengths of a dynamic block from its verbatim description. */
function lensFromHeader(h: number[]): [Uint8Array, Uint8Array] {
  const nl = h[0] + 257;
  const nd = h[2] + 1;
  const nc = h[4] + 4;
  const cl = new Uint8Array(19);
  let p = 6;
  for (let i = 0; i < nc; i++, p += 2) cl[CL_ORDER[i]] = h[p];
  const codes = canonical(cl);
  const lens = new Uint8Array(nl + nd);
  for (let i = 0; i < nl + nd; ) {
    let s = 0;
    while (s < 19 && !(cl[s] && cl[s] === h[p + 1] && codes[s] === h[p])) s++;
    if (s === 19) throw new NovaError("Corrupt deflate record");
    p += 2;
    if (s < 16) lens[i++] = s;
    else {
      let n = (s === 18 ? 11 : 3) + h[p];
      p += 2;
      const v = s === 16 ? lens[i - 1] : 0;
      while (n-- > 0 && i < nl + nd) lens[i++] = v;
    }
  }
  return [lens.slice(0, nl), lens.slice(nl)];
}

/** Serialise everything needed (besides the plain data) to rebuild the stream. */
export function packRecord(s: Inflated): Uint8Array {
  // choose the reference search depth that predicts the first tokens best
  let chain = CHAINS[1];
  let best = Infinity;
  const probeBlocks: Block[] = [];
  let left = 24000;
  for (const b of s.blocks) {
    const count = b.type === 0 ? b.count : Math.min(b.count, left);
    probeBlocks.push({ ...b, count });
    if (b.type !== 0) left -= count;
    if (left <= 0) break;
  }
  for (const c of CHAINS) {
    const e = Ent.encoder(4096);
    codeTokens(e, s.data, s.tokens, probeBlocks, c);
    const size = e.finish().length;
    if (size < best) {
      best = size;
      chain = c;
    }
  }
  const w = new ByteWriter(1024);
  w.varint(chain);
  w.byte(s.tail);
  w.varint(s.blocks.length);
  for (const b of s.blocks) {
    w.byte(b.type | (b.final << 2));
    w.varint(b.count);
    if (b.type === 0) w.byte(b.pad);
    if (b.type === 2) {
      w.varint(b.header.length / 2);
      for (let i = 0; i < b.header.length; i += 2) w.byte((b.header[i] & 31) | (b.header[i + 1] << 5));
      // values wider than 5 bits (run lengths) need their high bits
      for (let i = 0; i < b.header.length; i += 2) if (b.header[i + 1] > 5) w.byte(b.header[i] >> 5);
    }
  }
  const e = Ent.encoder(1024 + (s.tokens.length >> 4));
  codeTokens(e, s.data, s.tokens, s.blocks, chain);
  w.bytes(e.finish());
  return w.result();
}

export function unpackRecord(record: Uint8Array, data: Uint8Array): Uint8Array {
  const r = new ByteReader(record);
  const chain = r.varint();
  const tail = r.byte();
  const nb = r.varint();
  if (nb > data.length + 1024 || chain > 1 << 16) throw new NovaError("Corrupt deflate record");
  const blocks: Block[] = [];
  let total = 0;
  for (let i = 0; i < nb; i++) {
    const tb = r.byte();
    const blk: Block = { type: tb & 3, final: tb >> 2, header: [], litLens: FIXED_LIT, distLens: FIXED_DIST, pad: 0, count: r.varint() };
    if (blk.count > data.length) throw new NovaError("Corrupt deflate record");
    if (blk.type === 0) blk.pad = r.byte();
    else total += blk.count;
    if (blk.type === 2) {
      const n = r.varint();
      const packed = r.bytes(n);
      for (const p of packed) {
        // bit counts are 0..7, so they fit the top three bits
        blk.header.push(p & 31, p >> 5);
      }
      for (let k = 1; k < blk.header.length; k += 2) if (blk.header[k] > 5) blk.header[k - 1] |= r.byte() << 5;
      [blk.litLens, blk.distLens] = lensFromHeader(blk.header);
    }
    blocks.push(blk);
  }
  if (total > data.length) throw new NovaError("Corrupt deflate record");
  const tokens = new Array<number>(total).fill(0);
  codeTokens(Ent.decoder(record.subarray(r.pos)), data, tokens, blocks, chain);
  return deflateReplay(data, blocks, tokens, tail);
}

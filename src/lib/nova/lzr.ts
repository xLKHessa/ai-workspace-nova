/**
 * NOVA v0.3 - LZR: LZ77 parsing + context-modelled range coding (the "balanced" engine).
 *
 * v0.1 wrote LZ tokens as raw varints, so every literal cost 8 bits and every match header cost
 * whole bytes. LZR keeps the same hash-chain match finder idea but codes every decision with an
 * adaptive binary model:
 *   - is-match flag per (last two token kinds, position & 3)
 *   - four repeat-offset slots (rep0..rep3) - great for tables, records, structured binaries
 *   - literals with order-1 context, and "matched literal" coding right after a match
 *   - length coder (low/mid/high), distance slots + reverse-tree/aligned low bits
 * Typically 20-40 % smaller than v0.1 at comparable speed (and 5-20x faster than the CM engine).
 */
import { type BitCoder, DecCoder, EncCoder, Model, codeDirect, codeTree, codeTreeRev } from "./coder";
import { NovaError } from "./util";

const MIN_LEN = 3;
const MAX_LEN = MIN_LEN + 8 + 8 + 256 - 1; // 274

export interface LzrOptions {
  /** hash-chain candidates examined per position */
  chain: number;
  /** one-step lazy matching */
  lazy: boolean;
  /** stop searching once a match of this length is found */
  nice: number;
}

export const LZR_FAST: LzrOptions = { chain: 5, lazy: false, nice: 24 };
export const LZR_NORMAL: LzrOptions = { chain: 40, lazy: true, nice: 64 };
export const LZR_MAX: LzrOptions = { chain: 640, lazy: true, nice: MAX_LEN };

class LenCoder {
  choice = new Model(2);
  low = new Model(4 * 8);
  mid = new Model(4 * 8);
  high = new Model(256);
  code(c: BitCoder, ps: number, v: number): number {
    if (c.bit(this.choice, 0, v >= 8 ? 1 : 0) === 0) return codeTree(c, this.low, ps * 8, 3, v);
    if (c.bit(this.choice, 1, v >= 16 ? 1 : 0) === 0) return 8 + codeTree(c, this.mid, ps * 8, 3, v - 8);
    return 16 + codeTree(c, this.high, 0, 8, v - 16);
  }
}

class LzrModel {
  isMatch = new Model(9 * 4);
  isRep = new Model(9);
  repIdx = new Model(9 * 4);
  lit = new Model(16 * 0x300);
  lenM = new LenCoder();
  lenR = new LenCoder();
  slot = new Model(4 * 64);
  special: Model[] = [];
  align = new Model(16);
  state = 0;
  reps = [1, 1, 1, 1];

  constructor() {
    for (let s = 0; s < 14; s++) this.special.push(new Model(s < 4 ? 1 : 1 << ((s >>> 1) - 1)));
  }

  literal(c: BitCoder, byte: number, prev: number, matchByte: number): number {
    const base = (prev >>> 4) * 0x300;
    const m = this.lit;
    let sym = 1;
    if (matchByte < 0) {
      for (let i = 7; i >= 0; i--) sym = (sym << 1) | c.bit(m, base + sym, (byte >>> i) & 1);
      return sym & 255;
    }
    let offs = 0x100;
    let mb = matchByte;
    for (let i = 7; i >= 0; i--) {
      mb <<= 1;
      const matchBit = mb & offs;
      const b = c.bit(m, base + offs + matchBit + sym, (byte >>> i) & 1);
      sym = (sym << 1) | b;
      offs &= b ? matchBit : ~matchBit;
    }
    return sym & 255;
  }

  /** d is the 0-based distance (dist - 1) */
  distance(c: BitCoder, d: number, lenState: number): number {
    let slotIn = d;
    if (d >= 4) {
      const lg = 31 - Math.clz32(d);
      slotIn = 2 * lg + ((d >>> (lg - 1)) & 1);
    }
    const slot = codeTree(c, this.slot, lenState * 64, 6, slotIn);
    if (slot < 4) return slot;
    const fb = (slot >>> 1) - 1;
    const base = (2 | (slot & 1)) * 2 ** fb;
    const rest = d - base;
    if (slot < 14) return base + codeTreeRev(c, this.special[slot], 0, fb, rest);
    const hi = codeDirect(c, fb - 4, Math.floor(rest / 16));
    const lo = codeTreeRev(c, this.align, 0, 4, rest & 15);
    return base + hi * 16 + lo;
  }

  touchRep(idx: number) {
    const r = this.reps;
    const d = r[idx];
    for (let k = idx; k > 0; k--) r[k] = r[k - 1];
    r[0] = d;
  }
  pushDist(d: number) {
    const r = this.reps;
    r[3] = r[2];
    r[2] = r[1];
    r[1] = r[0];
    r[0] = d;
  }
}

export function lzrEncode(data: Uint8Array, opts: LzrOptions = LZR_NORMAL): Uint8Array {
  const n = data.length;
  const enc = new EncCoder((n >> 1) + 64);
  if (n === 0) return enc.finish();
  const m = new LzrModel();

  let wb = 16;
  while (wb < 24 && 1 << wb < n) wb++;
  const W = 1 << wb;
  const mask = W - 1;
  const HB = n < 1 << 16 ? 15 : n < 1 << 20 ? 18 : 20;
  const head = new Int32Array(1 << HB).fill(-1);
  const prev = new Int32Array(W);
  const hsh = 32 - HB;
  const hash3 = (i: number) => Math.imul(data[i] | (data[i + 1] << 8) | (data[i + 2] << 16), 0x9e3779b1) >>> hsh;
  let ins = 0;
  const insertTo = (p: number) => {
    if (opts.chain <= 8 && p - ins > 32) ins = p - 16; // fast mode: do not index the interior of long matches
    const lim = Math.min(p, n - 2);
    for (; ins < lim; ins++) {
      const h = hash3(ins);
      prev[ins & mask] = head[h];
      head[h] = ins;
    }
    if (ins < p) ins = p;
  };

  let sLen = 0;
  let sKind = 0; // 0 none, 1 rep, 2 match
  let sArg = 0;
  const search = (pos: number) => {
    sLen = 0;
    sKind = 0;
    sArg = 0;
    const maxL = Math.min(MAX_LEN, n - pos);
    if (maxL < MIN_LEN) return;
    let repLen = 0;
    let repIdx = 0;
    const reps = m.reps;
    for (let r = 0; r < 4; r++) {
      const d = reps[r];
      if (d > pos) continue;
      let l = 0;
      while (l < maxL && data[pos + l] === data[pos + l - d]) l++;
      if (l > repLen) {
        repLen = l;
        repIdx = r;
      }
    }
    let best = 0;
    let bestD = 0;
    let cand = head[hash3(pos)];
    let steps = opts.chain;
    while (cand >= 0 && steps-- > 0 && pos - cand < W) {
      if (data[cand + best] === data[pos + best]) {
        let l = 0;
        while (l < maxL && data[cand + l] === data[pos + l]) l++;
        if (l > best) {
          best = l;
          bestD = pos - cand;
          if (l >= maxL || l >= opts.nice) break;
        }
      }
      cand = prev[cand & mask];
    }
    if (best === 3 && bestD > 4096) best = 0;
    else if (best === 4 && bestD > 1 << 18) best = 0;
    if (repLen >= MIN_LEN && repLen + 1 >= best) {
      sLen = repLen;
      sKind = 1;
      sArg = repIdx;
    } else if (best >= MIN_LEN) {
      sLen = best;
      sKind = 2;
      sArg = bestD;
    }
  };

  const emitLiteral = (i: number) => {
    enc.bit(m.isMatch, m.state * 4 + (i & 3), 0);
    const afterMatch = m.state % 3 !== 0;
    m.literal(enc, data[i], i > 0 ? data[i - 1] : 0, afterMatch ? data[i - m.reps[0]] : -1);
    m.state = (m.state % 3) * 3;
  };

  // Incompressible stretches: after many consecutive misses, probe only every few positions
  // (like LZ4 / zstd "skip acceleration"). Keeps random / encrypted data at memory speed.
  const skipStart = opts.chain >= 300 ? 192 : opts.chain >= 30 ? 48 : 16;
  let missRun = 0;
  let skipLeft = 0;
  let i = 0;
  let cached = false;
  while (i < n) {
    insertTo(i);
    if (skipLeft > 0) {
      skipLeft--;
      emitLiteral(i);
      i++;
      continue;
    }
    if (!cached) search(i);
    cached = false;
    let len = sLen;
    let kind = sKind;
    let arg = sArg;

    if (kind !== 0 && opts.lazy && len < opts.nice && i + 1 < n) {
      insertTo(i + 1);
      search(i + 1);
      if (sKind !== 0 && sLen > len + (sKind === 1 ? 0 : 1)) {
        emitLiteral(i);
        i++;
        cached = true;
        continue;
      }
      // keep the decision for position i (len/kind/arg were captured before the probe)
    }

    if (kind === 0) {
      emitLiteral(i);
      i++;
      if (++missRun >= skipStart) skipLeft = Math.min(missRun >> 4, 12);
      continue;
    }
    missRun = 0;
    const ps = i & 3;
    enc.bit(m.isMatch, m.state * 4 + ps, 1);
    if (kind === 1) {
      enc.bit(m.isRep, m.state, 1);
      codeTree(enc, m.repIdx, m.state * 4, 2, arg);
      m.lenR.code(enc, ps, len - MIN_LEN);
      m.touchRep(arg);
      m.state = (m.state % 3) * 3 + 2;
    } else {
      enc.bit(m.isRep, m.state, 0);
      m.lenM.code(enc, ps, len - MIN_LEN);
      m.distance(enc, arg - 1, Math.min(len - MIN_LEN, 3));
      m.pushDist(arg);
      m.state = (m.state % 3) * 3 + 1;
    }
    i += len;
  }
  return enc.finish();
}

export function lzrDecode(payload: Uint8Array, n: number): Uint8Array {
  const out = new Uint8Array(n);
  if (n === 0) return out;
  const dec = new DecCoder(payload);
  const m = new LzrModel();
  let i = 0;
  while (i < n) {
    const ps = i & 3;
    if (dec.bit(m.isMatch, m.state * 4 + ps) === 0) {
      const afterMatch = m.state % 3 !== 0;
      out[i] = m.literal(dec, 0, i > 0 ? out[i - 1] : 0, afterMatch ? out[i - m.reps[0]] : -1);
      m.state = (m.state % 3) * 3;
      i++;
      continue;
    }
    let len: number;
    let dist: number;
    if (dec.bit(m.isRep, m.state) === 1) {
      const idx = codeTree(dec, m.repIdx, m.state * 4, 2, 0);
      len = m.lenR.code(dec, ps, 0) + MIN_LEN;
      dist = m.reps[idx];
      m.touchRep(idx);
      m.state = (m.state % 3) * 3 + 2;
    } else {
      len = m.lenM.code(dec, ps, 0) + MIN_LEN;
      dist = m.distance(dec, 0, Math.min(len - MIN_LEN, 3)) + 1;
      m.pushDist(dist);
      m.state = (m.state % 3) * 3 + 1;
    }
    if (dist < 1 || dist > i || i + len > n) throw new NovaError("Corrupt LZR stream (bad match)");
    if (dist >= len) {
      out.copyWithin(i, i - dist, i - dist + len);
      i += len;
    } else for (let k = 0; k < len; k++, i++) out[i] = out[i - dist];
  }
  return out;
}

/**
 * NOVA v0.1 - custom LZ pattern engine with explicit repeated-byte (run) detection.
 *
 * Token stream (all integers are NOVA varints):
 *   control = n * 4 + type
 *   type 0  LITERALS : n literal bytes follow (n >= 1)
 *   type 1  MATCH    : copy (n + MIN_MATCH) bytes from `distance` back; varint distance follows
 *   type 2  RUN      : (n + MIN_RUN) copies of the single byte that follows
 *   type 3  REPMATCH : copy (n + MIN_MATCH) bytes using the previous match distance
 * The decoder knows the original length, so there is no terminator token.
 */
import { ByteReader, ByteWriter, NovaError } from "./util";

const MIN_MATCH = 4;
const MIN_RUN = 8;
const MAX_LEN = 1 << 18;

export interface LzOptions {
  /** Maximum hash-chain candidates examined per position. */
  chain: number;
  /** One-step lazy matching. */
  lazy: boolean;
}

export const LZ_FAST: LzOptions = { chain: 12, lazy: false };
export const LZ_NORMAL: LzOptions = { chain: 96, lazy: true };
export const LZ_MAX: LzOptions = { chain: 768, lazy: true };

function varintLen(v: number): number {
  let n = 1;
  while (v >= 128) {
    v = Math.floor(v / 128);
    n++;
  }
  return n;
}

export function lzCompress(data: Uint8Array, opts: LzOptions = LZ_NORMAL): Uint8Array {
  const n = data.length;
  const w = new ByteWriter((n >> 1) + 64);
  if (n === 0) return w.result();

  const HB = n < 1 << 16 ? 14 : n < 1 << 20 ? 17 : 20;
  const head = new Int32Array(1 << HB).fill(-1);
  const prev = new Int32Array(n);
  const hshift = 32 - HB;

  const hashAt = (i: number) =>
    Math.imul(data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24), 0x9e3779b1) >>> hshift;

  const insert = (i: number) => {
    if (i + MIN_MATCH <= n) {
      const h = hashAt(i);
      prev[i] = head[h];
      head[h] = i;
    }
  };

  let bestLen = 0;
  let bestDist = 0;

  const find = (i: number) => {
    bestLen = 0;
    bestDist = 0;
    if (i + MIN_MATCH > n) return;
    const maxL = Math.min(MAX_LEN, n - i);
    let cand = head[hashAt(i)];
    let steps = opts.chain;
    while (cand >= 0 && steps-- > 0) {
      if (data[cand + bestLen] === data[i + bestLen] || bestLen === 0) {
        let l = 0;
        while (l < maxL && data[cand + l] === data[i + l]) l++;
        if (l > bestLen) {
          bestLen = l;
          bestDist = i - cand;
          if (l >= maxL || l >= 4096) break;
        }
      }
      cand = prev[cand];
    }
  };

  const matchCost = (len: number, dist: number) => 1 + (len - MIN_MATCH >= 32 ? 1 : 0) + varintLen(dist);

  let litStart = 0;
  let lastDist = 0;

  const flush = (end: number) => {
    if (end > litStart) {
      w.varint((end - litStart) * 4);
      w.bytes(data.subarray(litStart, end));
    }
  };

  let i = 0;
  while (i < n) {
    // 1. repeated-byte detection
    const b = data[i];
    let r = 1;
    while (i + r < n && data[i + r] === b) r++;
    if (r >= MIN_RUN) {
      flush(i);
      w.varint((r - MIN_RUN) * 4 + 2);
      w.byte(b);
      insert(i);
      i += r;
      litStart = i;
      continue;
    }

    // 2. repeat-offset candidate
    let repLen = 0;
    if (lastDist > 0 && i >= lastDist) {
      const maxL = Math.min(MAX_LEN, n - i);
      while (repLen < maxL && data[i + repLen] === data[i + repLen - lastDist]) repLen++;
    }

    // 3. hash-chain search
    find(i);
    let len = bestLen;
    let dist = bestDist;
    const accept = len >= MIN_MATCH && len - matchCost(len, dist) >= 2;
    if (!accept) {
      len = 0;
    }

    let useRep = repLen >= MIN_MATCH && repLen + 1 >= len;

    // 4. lazy matching: would starting one byte later give a clearly longer match?
    if (opts.lazy && (len > 0 || useRep) && Math.max(len, repLen) < 64 && i + 1 < n) {
      const cur = useRep ? repLen : len;
      insert(i);
      find(i + 1);
      const nl = bestLen;
      const nd = bestDist;
      if (nl >= MIN_MATCH && nl > cur + 1 && nl - matchCost(nl, nd) >= 2) {
        i++;
        continue; // emit data[i-1] as a literal (it stays in the pending literal run)
      }
      // restore best for position i
      bestLen = len;
      bestDist = dist;
      // position i already inserted; avoid double insert below
      if (useRep) {
        flush(i);
        w.varint((repLen - MIN_MATCH) * 4 + 3);
        for (let k = i + 1; k < i + repLen && k < i + 600; k++) insert(k);
        i += repLen;
        litStart = i;
        continue;
      }
      flush(i);
      w.varint((len - MIN_MATCH) * 4 + 1);
      w.varint(dist);
      lastDist = dist;
      for (let k = i + 1; k < i + len && k < i + 600; k++) insert(k);
      i += len;
      litStart = i;
      continue;
    }

    if (useRep) {
      flush(i);
      w.varint((repLen - MIN_MATCH) * 4 + 3);
      for (let k = i; k < i + repLen && k < i + 600; k++) insert(k);
      i += repLen;
      litStart = i;
      continue;
    }
    if (len > 0) {
      flush(i);
      w.varint((len - MIN_MATCH) * 4 + 1);
      w.varint(dist);
      lastDist = dist;
      for (let k = i; k < i + len && k < i + 600; k++) insert(k);
      i += len;
      litStart = i;
      continue;
    }

    insert(i);
    i++;
  }
  flush(n);
  return w.result();
}

export function lzDecompress(payload: Uint8Array, originalLength: number): Uint8Array {
  const out = new Uint8Array(originalLength);
  const r = new ByteReader(payload);
  let o = 0;
  let lastDist = 0;
  while (o < originalLength) {
    const c = r.varint();
    const type = c % 4;
    const cnt = Math.floor(c / 4);
    if (type === 0) {
      if (cnt < 1 || o + cnt > originalLength) throw new NovaError("Corrupt LZ stream (literal overrun)");
      out.set(r.bytes(cnt), o);
      o += cnt;
    } else if (type === 2) {
      const len = cnt + MIN_RUN;
      if (o + len > originalLength) throw new NovaError("Corrupt LZ stream (run overrun)");
      out.fill(r.byte(), o, o + len);
      o += len;
    } else {
      const len = cnt + MIN_MATCH;
      let dist = lastDist;
      if (type === 1) {
        dist = r.varint();
        lastDist = dist;
      }
      if (dist < 1 || dist > o || o + len > originalLength) throw new NovaError("Corrupt LZ stream (bad match)");
      if (dist >= len) {
        out.copyWithin(o, o - dist, o - dist + len);
        o += len;
      } else {
        for (let k = 0; k < len; k++, o++) out[o] = out[o - dist];
      }
    }
  }
  return out;
}

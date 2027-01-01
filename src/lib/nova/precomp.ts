/**
 * NOVA v0.4 - recompression of DEFLATE containers (PNG, ZIP / Office / APK / JAR, gzip, PDF).
 *
 * Each hidden stream is inflated, its contents are compressed by the normal NOVA engines (which may
 * recurse, e.g. a PNG or JPEG inside a ZIP), and a small record lets the decoder rebuild the
 * original DEFLATE bytes exactly. Every stream is proven to rebuild before it is used.
 */
import { inflate, packRecord, unpackRecord, type Inflated } from "./deflate";
import { detectPcm } from "./audio";
import { isGif } from "./gif";
import { detectRaster, interleaved, pixDecode, pixEncode } from "./image";
import { LZR_FAST, lzrEncode } from "./lzr";
import { ByteReader, ByteWriter, NovaError, bytesEqual, crc32 } from "./util";

export interface Inner {
  /** `stride` is an optional row / record width hint */
  pack(data: Uint8Array, stride?: number): Uint8Array;
  unpack(archive: Uint8Array): Uint8Array;
  lite: boolean;
}

const MAX_INFLATED = 1 << 28;
const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const be32 = (d: Uint8Array, o: number) => d[o] * 0x1000000 + (d[o + 1] << 16) + (d[o + 2] << 8) + d[o + 3];
const isPng = (d: Uint8Array) => d.length > 45 && PNG_SIG.every((v, i) => d[i] === v);

export function looksLikeContainer(d: Uint8Array): boolean {
  if (d.length < 64) return false;
  return (
    isPng(d) ||
    (d[0] === 0x50 && d[1] === 0x4b && d[2] === 3 && d[3] === 4) ||
    (d[0] === 0x1f && d[1] === 0x8b && d[2] === 8) ||
    (d[0] === 0x25 && d[1] === 0x50 && d[2] === 0x44 && d[3] === 0x46)
  );
}

interface Found {
  start: number;
  inflated: Inflated;
  record: Uint8Array;
}

/** Inflate the stream at `start` and prove that it can be rebuilt. */
function tryStream(d: Uint8Array, start: number, budget: { left: number }): Found | null {
  try {
    const inflated = inflate(d.subarray(start), budget.left);
    if (inflated.used < 48) return null;
    const record = packRecord(inflated);
    if (!bytesEqual(unpackRecord(record, inflated.data), d.subarray(start, start + inflated.used))) return null;
    budget.left -= inflated.data.length;
    return { start, inflated, record };
  } catch (e) {
    if (e instanceof NovaError) return null;
    throw e;
  }
}

function findStreams(d: Uint8Array): Found[] {
  const out: Found[] = [];
  const budget = { left: MAX_INFLATED };
  const add = (start: number) => {
    const f = tryStream(d, start, budget);
    if (f) out.push(f);
    return f;
  };
  if (d[0] === 0x50 && d[1] === 0x4b) {
    for (let i = 0; i + 30 < d.length; i++) {
      if (d[i] !== 0x50 || d[i + 1] !== 0x4b || d[i + 2] !== 3 || d[i + 3] !== 4) continue;
      const encrypted = d[i + 6] & 1;
      const method = d[i + 8] | (d[i + 9] << 8);
      if (method !== 8 || encrypted) continue;
      const start = i + 30 + (d[i + 26] | (d[i + 27] << 8)) + (d[i + 28] | (d[i + 29] << 8));
      const f = add(start);
      if (f) i = start + f.inflated.used - 1;
    }
  } else if (d[0] === 0x1f && d[1] === 0x8b) {
    const flags = d[3];
    let p = 10;
    if (flags & 4) p += 2 + (d[p] | (d[p + 1] << 8));
    for (const bit of [8, 16])
      if (flags & bit) {
        while (p < d.length && d[p]) p++;
        p++;
      }
    if (flags & 2) p += 2;
    add(p);
  } else {
    for (let i = 0; i + 16 < d.length; i++) {
      // "stream" followed by a newline and a zlib header
      if (d[i] !== 0x73 || d[i + 1] !== 0x74 || d[i + 2] !== 0x72 || d[i + 3] !== 0x65 || d[i + 4] !== 0x61 || d[i + 5] !== 0x6d) continue;
      let p = i + 6;
      if (d[p] === 13) p++;
      if (d[p] !== 10) continue;
      p++;
      if ((d[p] & 15) !== 8 || ((d[p] << 8) | d[p + 1]) % 31 !== 0) continue;
      const f = add(p + 2);
      if (f) i = p + 2 + f.inflated.used - 1;
    }
  }
  return out;
}

const writeBlock = (w: ByteWriter, b: Uint8Array) => {
  w.varint(b.length);
  w.bytes(b);
};
const readBlock = (r: ByteReader) => r.bytes(r.varint());

// ---------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------
function paeth(a: number, b: number, c: number) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** dir -1 removes PNG row filters, +1 applies them again */
function refilter(src: Uint8Array, filters: Uint8Array, rowBytes: number, bpp: number, apply: boolean): Uint8Array {
  const h = filters.length;
  const raw = apply ? src : new Uint8Array(rowBytes * h);
  const filtered = apply ? new Uint8Array((rowBytes + 1) * h) : src;
  for (let y = 0; y < h; y++) {
    const f = filters[y];
    if (apply) filtered[y * (rowBytes + 1)] = f;
    for (let x = 0; x < rowBytes; x++) {
      const at = y * rowBytes + x;
      const a = x >= bpp ? raw[at - bpp] : 0;
      const b = y ? raw[at - rowBytes] : 0;
      const c = x >= bpp && y ? raw[at - rowBytes - bpp] : 0;
      const p = f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? paeth(a, b, c) : 0;
      const fa = y * (rowBytes + 1) + 1 + x;
      if (apply) filtered[fa] = (raw[at] - p) & 255;
      else raw[at] = (filtered[fa] + p) & 255;
    }
  }
  return apply ? filtered : raw;
}

function pngEncode(d: Uint8Array, inner: Inner): Uint8Array | null {
  const others = new ByteWriter(1024);
  others.bytes(d.subarray(0, 8));
  const idat = new ByteWriter(d.length);
  const lengths: number[] = [];
  let at = -1;
  let p = 8;
  while (p + 12 <= d.length) {
    const len = be32(d, p);
    const end = p + 12 + len;
    if (end > d.length) break;
    if (String.fromCharCode(d[p + 4], d[p + 5], d[p + 6], d[p + 7]) === "IDAT") {
      if (at >= 0 && at !== others.pos) return null; // IDAT chunks must be consecutive
      at = others.pos;
      if (crc32(d.subarray(p + 4, end - 4)) !== be32(d, end - 4)) return null;
      lengths.push(len);
      idat.bytes(d.subarray(p + 8, end - 4));
    } else others.bytes(d.subarray(p, end));
    p = end;
  }
  others.bytes(d.subarray(p));
  if (at < 0) return null;
  const z = idat.result();
  const f = tryStream(z, 2, { left: MAX_INFLATED });
  if (!f) return null;
  const data = f.inflated.data;

  const w = new ByteWriter(d.length);
  w.byte(1);
  w.varint(at);
  w.varint(lengths.length);
  for (const l of lengths) w.varint(l);
  writeBlock(w, inner.pack(others.result()));
  writeBlock(w, z.subarray(0, 2));
  writeBlock(w, z.subarray(2 + f.inflated.used));
  writeBlock(w, f.record);

  const width = be32(d, 16);
  const height = be32(d, 20);
  const channels = [1, 0, 3, 1, 2, 0, 4][d[25]] ?? 0;
  const rowBytes = width * channels;
  const rows = d[24] === 8 && d[28] === 0 && channels && data.length === (rowBytes + 1) * height;
  let filters: Uint8Array | null = null;
  if (rows) {
    filters = new Uint8Array(height);
    for (let y = 0; y < height; y++) filters[y] = data[y * (rowBytes + 1)];
    if (filters.some((v) => v > 4)) filters = null;
  }
  if (filters) {
    const raw = refilter(data, filters, rowBytes, channels, false);
    const pix = pixEncode(raw, interleaved(0, width, height, channels, rowBytes), inner.lite);
    // flat graphics / screenshots repeat exactly: only then is the general engine worth running
    const general = lzrEncode(raw, LZR_FAST).length < pix.length * 1.4 ? inner.pack(raw, rowBytes) : null;
    const usePix = !general || pix.length <= general.length;
    w.byte(usePix ? 1 : 2);
    w.varint(rowBytes);
    w.byte(channels);
    w.varint(height);
    writeBlock(w, inner.pack(filters));
    writeBlock(w, usePix ? pix : general);
    return w.result();
  }
  w.byte(0);
  writeBlock(w, inner.pack(data));
  return w.result();
}

function pngDecode(r: ByteReader, n: number, inner: Inner): Uint8Array {
  const at = r.varint();
  const count = r.varint();
  if (count < 1 || count > n) throw new NovaError("Corrupt PNG record");
  const lengths = Array.from({ length: count }, () => r.varint());
  const others = inner.unpack(readBlock(r));
  const head = readBlock(r);
  const trail = readBlock(r);
  const record = readBlock(r);
  const mode = r.byte();
  let data: Uint8Array;
  if (mode === 0) data = inner.unpack(readBlock(r));
  else {
    const rowBytes = r.varint();
    const channels = r.byte();
    const height = r.varint();
    if (rowBytes * height > MAX_INFLATED || channels < 1 || channels > 4) throw new NovaError("Corrupt PNG record");
    const filters = inner.unpack(readBlock(r));
    const body = readBlock(r);
    const raw = mode === 1 ? pixDecode(body, rowBytes * height) : inner.unpack(body);
    if (filters.length !== height || raw.length !== rowBytes * height) throw new NovaError("Corrupt PNG record");
    data = refilter(raw, filters, rowBytes, channels, true);
  }
  const deflated = unpackRecord(record, data);
  const z = new ByteWriter(n);
  z.bytes(head);
  z.bytes(deflated);
  z.bytes(trail);
  const stream = z.result();

  const out = new ByteWriter(n);
  out.bytes(others.subarray(0, at));
  let off = 0;
  for (const len of lengths) {
    if (off + len > stream.length) throw new NovaError("Corrupt PNG record");
    const chunk = new Uint8Array(4 + len);
    chunk.set([73, 68, 65, 84]);
    chunk.set(stream.subarray(off, off + len), 4);
    off += len;
    const be = (v: number) => out.bytes(new Uint8Array([v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]));
    be(len);
    out.bytes(chunk);
    be(crc32(chunk));
  }
  out.bytes(others.subarray(at));
  return out.result();
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------
export function precompEncode(d: Uint8Array, inner: Inner): Uint8Array | null {
  if (isPng(d)) return pngEncode(d, inner);
  const found = findStreams(d);
  if (!found.length) return null;
  if (found.length > 1 && d[0] === 0x50) return solidEncode(d, found, inner);
  const rest = new ByteWriter(d.length);
  const w = new ByteWriter(d.length);
  w.byte(0);
  w.varint(found.length);
  let prev = 0;
  for (const f of found) {
    rest.bytes(d.subarray(prev, f.start));
    w.varint(f.start - prev);
    writeBlock(w, f.record);
    writeBlock(w, inner.pack(f.inflated.data));
    prev = f.start + f.inflated.used;
  }
  rest.bytes(d.subarray(prev));
  writeBlock(w, inner.pack(rest.result()));
  return w.result();
}

/** v0.5: plain members of a ZIP share one model (bit-exact rebuild of the .zip is preserved). */
function solidEncode(d: Uint8Array, found: Found[], inner: Inner): Uint8Array {
  const rest = new ByteWriter(d.length);
  const solid = new ByteWriter(d.length);
  const w = new ByteWriter(d.length);
  w.byte(2);
  w.varint(found.length);
  let prev = 0;
  for (const f of found) {
    rest.bytes(d.subarray(prev, f.start));
    w.varint(f.start - prev);
    writeBlock(w, f.record);
    const data = f.inflated.data;
    const special = looksLikeContainer(data) || detectRaster(data) || detectPcm(data) || (data[0] === 0xff && data[1] === 0xd8) || isGif(data);
    w.byte(special ? 0 : 1);
    if (special) writeBlock(w, inner.pack(data));
    else {
      w.varint(data.length);
      solid.bytes(data);
    }
    prev = f.start + f.inflated.used;
  }
  rest.bytes(d.subarray(prev));
  writeBlock(w, inner.pack(solid.result()));
  writeBlock(w, inner.pack(rest.result()));
  return w.result();
}

export function precompDecode(payload: Uint8Array, n: number, inner: Inner): Uint8Array {
  const r = new ByteReader(payload);
  const mode = r.byte();
  if (mode === 1) return pngDecode(r, n, inner);
  const count = r.varint();
  if (count < 1 || count > n) throw new NovaError("Corrupt container record");
  const parts: { gap: number; stream: Uint8Array }[] = [];
  const pending: { i: number; record: Uint8Array; length: number }[] = [];
  for (let i = 0; i < count; i++) {
    const gap = r.varint();
    const record = readBlock(r);
    if (mode === 2 && r.byte() === 1) {
      pending.push({ i: parts.length, record, length: r.varint() });
      parts.push({ gap, stream: new Uint8Array(0) });
      continue;
    }
    const data = inner.unpack(readBlock(r));
    parts.push({ gap, stream: unpackRecord(record, data) });
  }
  if (mode === 2) {
    const solid = inner.unpack(readBlock(r));
    let at = 0;
    for (const s of pending) {
      parts[s.i].stream = unpackRecord(s.record, solid.subarray(at, at + s.length));
      at += s.length;
    }
  }
  const rest = inner.unpack(readBlock(r));
  const out = new ByteWriter(n);
  let used = 0;
  for (const p of parts) {
    out.bytes(rest.subarray(used, used + p.gap));
    used += p.gap;
    out.bytes(p.stream);
  }
  out.bytes(rest.subarray(used));
  return out.result();
}

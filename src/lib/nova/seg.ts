/**
 * NOVA-SEG (v0.5) - for files that are mostly hard to compress.
 *
 * Instead of one model for everything, the file is cut into typed segments:
 *   - embedded baseline / progressive JPEGs (MP3 cover art, PDF images, tar, firmware) -> NOVA-JPEG
 *   - MP3 frame headers + side info, separated from the Huffman-coded audio
 *   - MP4 / MOV sample tables, delta coded and split into byte planes
 *   - random-looking blocks, stored raw so they cannot poison the model
 *   - everything else, pooled and compressed together
 */
import { jpegxDecode, jpegxEncode } from "./jpegx";
import { LZR_FAST, lzrEncode } from "./lzr";
import type { Inner } from "./precomp";
import { ByteReader, ByteWriter, NovaError, bytesEqual } from "./util";

const POOL = 0;
const RAW = 1;
const JPEG = 2;
const TABLE = 3;
const MP3 = 4;

interface Seg {
  type: number;
  start: number;
  end: number;
  blob?: Uint8Array;
  /** words per table record */
  rec?: number;
}

// ---------------------------------------------------------------- embedded JPEG
function jpegEnd(d: Uint8Array, s: number): number {
  let p = s + 2;
  while (p + 4 <= d.length) {
    if (d[p] !== 0xff) return -1;
    const m = d[p + 1];
    if (m === 0xff) p++;
    else if (m === 0xd9) return p + 2;
    else if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) p += 2;
    else {
      p += 2 + (d[p + 2] << 8) + d[p + 3];
      if (m === 0xda)
        while (p + 1 < d.length && !(d[p] === 0xff && d[p + 1] !== 0 && d[p + 1] !== 0xff && (d[p + 1] < 0xd0 || d[p + 1] > 0xd7))) p++;
    }
  }
  return p + 2 <= d.length && d[p] === 0xff && d[p + 1] === 0xd9 ? p + 2 : -1;
}

function findJpegs(d: Uint8Array): Seg[] {
  const out: Seg[] = [];
  for (let i = 0; i + 2048 < d.length && out.length < 256; i++) {
    if (d[i] !== 0xff || d[i + 1] !== 0xd8 || d[i + 2] !== 0xff) continue;
    const end = jpegEnd(d, i);
    if (end < 0 || end - i < 2048 || (i === 0 && end === d.length)) continue;
    const src = d.subarray(i, end);
    try {
      const blob = jpegxEncode(src);
      if (blob && blob.length < src.length * 0.97 && bytesEqual(jpegxDecode(blob, src.length), src)) {
        out.push({ type: JPEG, start: i, end, blob });
        i = end - 1;
      }
    } catch {
      // unsupported flavour: leave the bytes in the pool
    }
  }
  return out;
}

// ---------------------------------------------------------------- MP3
const BR1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const SR = [44100, 48000, 32000];

/** total and header+side-info length of an MPEG layer III frame at `p` */
function mp3Frame(d: Uint8Array, p: number): { len: number; head: number } | null {
  if (p + 4 > d.length || d[p] !== 0xff || (d[p + 1] & 0xe0) !== 0xe0) return null;
  const ver = (d[p + 1] >> 3) & 3;
  if (ver === 1 || ((d[p + 1] >> 1) & 3) !== 1) return null;
  const bi = d[p + 2] >> 4;
  const si = (d[p + 2] >> 2) & 3;
  if (bi === 0 || bi === 15 || si === 3) return null;
  const v1 = ver === 3;
  const rate = SR[si] >> (v1 ? 0 : ver === 2 ? 1 : 2);
  const len = Math.floor(((v1 ? 144 : 72) * (v1 ? BR1 : BR2)[bi] * 1000) / rate) + ((d[p + 2] >> 1) & 1);
  const mono = d[p + 3] >> 6 === 3;
  const head = 4 + (d[p + 1] & 1 ? 0 : 2) + (v1 ? (mono ? 17 : 32) : mono ? 9 : 17);
  return len > head ? { len, head } : null;
}

function findMp3(d: Uint8Array): Seg[] {
  const out: Seg[] = [];
  const id3 = d[0] === 0x49 && d[1] === 0x44 && d[2] === 0x33;
  if (!id3 && !(d[0] === 0xff && (d[1] & 0xe0) === 0xe0)) return out;
  let p = 0;
  while (p + 4 < d.length) {
    let q = p;
    let count = 0;
    for (let f = mp3Frame(d, q); f && q + f.len <= d.length; f = mp3Frame(d, q)) {
      q += f.len;
      count++;
    }
    if (count >= 24) {
      out.push({ type: MP3, start: p, end: q });
      p = q;
    } else p++;
  }
  return out;
}

function mp3Split(d: Uint8Array): { heads: Uint8Array; body: Uint8Array } {
  const h = new ByteWriter(d.length >> 3);
  const b = new ByteWriter(d.length);
  for (let p = 0; p < d.length; ) {
    const f = mp3Frame(d, p)!;
    h.bytes(d.subarray(p, p + f.head));
    b.bytes(d.subarray(p + f.head, p + f.len));
    p += f.len;
  }
  return { heads: h.result(), body: b.result() };
}

function mp3Join(heads: Uint8Array, body: Uint8Array, n: number): Uint8Array {
  const out = new Uint8Array(n);
  let h = 0;
  let b = 0;
  for (let p = 0; p < n; ) {
    const f = mp3Frame(heads, h);
    if (!f || p + f.len > n || h + f.head > heads.length || b + f.len - f.head > body.length) throw new NovaError("Corrupt MP3 segment");
    out.set(heads.subarray(h, h + f.head), p);
    out.set(body.subarray(b, b + f.len - f.head), p + f.head);
    h += f.head;
    b += f.len - f.head;
    p += f.len;
  }
  return out;
}

// ---------------------------------------------------------------- MP4 sample tables
const be32 = (d: Uint8Array, o: number) => (d[o] * 0x1000000 + (d[o + 1] << 16) + (d[o + 2] << 8) + d[o + 3]) >>> 0;

function findTables(d: Uint8Array): Seg[] {
  const out: Seg[] = [];
  if (d.length < 16 || String.fromCharCode(d[4], d[5], d[6], d[7]) !== "ftyp") return out;
  const walk = (from: number, to: number, depth: number) => {
    let p = from;
    while (p + 8 <= to) {
      let size = be32(d, p);
      const type = String.fromCharCode(d[p + 4], d[p + 5], d[p + 6], d[p + 7]);
      let head = 8;
      if (size === 1 && p + 16 <= to) {
        size = be32(d, p + 8) * 2 ** 32 + be32(d, p + 12);
        head = 16;
      } else if (size === 0) size = to - p;
      if (size < head || p + size > to) return;
      const body = p + head;
      if (depth < 8 && ["moov", "trak", "mdia", "minf", "stbl"].includes(type)) walk(body, p + size, depth + 1);
      const layout: Record<string, [number, number]> = { stsz: [12, 1], stco: [8, 1], co64: [8, 2], stts: [8, 2], ctts: [8, 2], stss: [8, 1], stsc: [8, 3] };
      const l = layout[type];
      if (l) {
        const start = body + l[0];
        const len = Math.floor((p + size - start) / 4) * 4;
        if (len >= 128) out.push({ type: TABLE, start, end: start + len, rec: l[1] });
      }
      p += size;
    }
  };
  walk(0, d.length, 0);
  return out;
}

/** big-endian 32-bit delta against the previous record, then four byte planes */
function tableForward(d: Uint8Array, rec: number): Uint8Array {
  const n = d.length >> 2;
  const out = new Uint8Array(d.length);
  for (let i = 0; i < n; i++) {
    const v = (be32(d, i * 4) - (i >= rec ? be32(d, (i - rec) * 4) : 0)) >>> 0;
    for (let k = 0; k < 4; k++) out[k * n + i] = v >>> (24 - 8 * k);
  }
  return out;
}

function tableInverse(t: Uint8Array, rec: number): Uint8Array {
  const n = t.length >> 2;
  const out = new Uint8Array(t.length);
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (let k = 0; k < 4; k++) v = v * 256 + t[k * n + i];
    v = (v + (i >= rec ? be32(out, (i - rec) * 4) : 0)) >>> 0;
    for (let k = 0; k < 4; k++) out[i * 4 + k] = v >>> (24 - 8 * k);
  }
  return out;
}

// ---------------------------------------------------------------- incompressible blocks
const BLOCK = 32 * 1024;

function looksRandom(b: Uint8Array): boolean {
  if (b.length < 4096) return false;
  const h = new Uint32Array(256);
  for (let i = 0; i < b.length; i++) h[b[i]]++;
  let e = 0;
  for (const c of h) if (c) e -= (c / b.length) * Math.log2(c / b.length);
  return e > 7.94 && lzrEncode(b, LZR_FAST).length > b.length * 0.995;
}

export function segEncode(d: Uint8Array, inner: Inner): Uint8Array | null {
  if (d.length < 4096) return null;
  const special = [...findTables(d), ...findJpegs(d), ...findMp3(d)].sort((a, b) => a.start - b.start);
  const segs: Seg[] = [];
  let raw = 0;
  let pooled = 0;
  const gap = (from: number, to: number) => {
    for (let p = from; p < to; p += BLOCK) {
      const end = Math.min(to, p + BLOCK);
      const type = looksRandom(d.subarray(p, end)) ? RAW : POOL;
      if (type === RAW) raw += end - p;
      else pooled += end - p;
      const last = segs[segs.length - 1];
      if (last && last.type === type && last.end === p) last.end = end;
      else segs.push({ type, start: p, end });
    }
  };
  let at = 0;
  let found = 0;
  for (const s of special) {
    if (s.start < at) continue;
    gap(at, s.start);
    segs.push(s);
    at = s.end;
    found++;
  }
  gap(at, d.length);
  if (!found && (raw === 0 || pooled === 0)) return null;

  const w = new ByteWriter(d.length);
  const pool = new ByteWriter(1024);
  const tables = new ByteWriter(1024);
  const raws = new ByteWriter(1024);
  const block = (b: Uint8Array) => {
    w.varint(b.length);
    w.bytes(b);
  };
  w.varint(segs.length);
  for (const s of segs) {
    const src = d.subarray(s.start, s.end);
    w.byte(s.type);
    w.varint(src.length);
    if (s.type === POOL) pool.bytes(src);
    else if (s.type === RAW) raws.bytes(src);
    else if (s.type === JPEG) block(s.blob!);
    else if (s.type === TABLE) {
      w.byte(s.rec!);
      tables.bytes(tableForward(src, s.rec!));
    } else {
      const { heads, body } = mp3Split(src);
      block(inner.pack(heads));
      w.varint(body.length);
      raws.bytes(body);
    }
  }
  block(inner.pack(tables.result()));
  block(inner.pack(pool.result()));
  w.bytes(raws.result());
  return w.result();
}

export function segDecode(payload: Uint8Array, n: number, inner: Inner): Uint8Array {
  const r = new ByteReader(payload);
  const block = () => r.bytes(r.varint());
  const count = r.varint();
  if (count > n + 1) throw new NovaError("Corrupt segment table");
  const segs: { type: number; len: number; data?: Uint8Array; rec?: number; bodyLen?: number }[] = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    const type = r.byte();
    const len = r.varint();
    total += len;
    if (total > n) throw new NovaError("Corrupt segment table");
    if (type === JPEG) segs.push({ type, len, data: jpegxDecode(block(), len) });
    else if (type === TABLE) segs.push({ type, len, rec: r.byte() });
    else if (type === MP3) segs.push({ type, len, data: inner.unpack(block()), bodyLen: r.varint() });
    else if (type === POOL || type === RAW) segs.push({ type, len });
    else throw new NovaError("Unknown segment type");
  }
  const tables = inner.unpack(block());
  const pool = inner.unpack(block());
  const out = new Uint8Array(n);
  let o = 0;
  let t = 0;
  let p = 0;
  for (const s of segs) {
    if (s.type === POOL) {
      out.set(pool.subarray(p, p + s.len), o);
      p += s.len;
    } else if (s.type === RAW) out.set(r.bytes(s.len), o);
    else if (s.type === TABLE) {
      out.set(tableInverse(tables.subarray(t, t + s.len), s.rec!), o);
      t += s.len;
    } else if (s.type === MP3) out.set(mp3Join(s.data!, r.bytes(s.bodyLen!), s.len), o);
    else out.set(s.data!, o);
    o += s.len;
  }
  return out;
}

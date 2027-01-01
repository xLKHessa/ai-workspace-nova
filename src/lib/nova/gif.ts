/**
 * NOVA-GIF (v0.5) - lossless GIF recompression. The LZW streams are decoded to pixel indices,
 * which the context model compresses far better, and re-encoded bit for bit on restore.
 * If a file's LZW encoder cannot be reproduced exactly, this engine declines.
 */
import type { Inner } from "./precomp";
import { ByteReader, ByteWriter, NovaError, bytesEqual } from "./util";

const MAX_PIXELS = 1 << 27;

interface Frame {
  at: number;
  min: number;
  width: number;
  count: number;
  clears: number[];
  blocks: number[];
}

function lzwDecode(src: Uint8Array, min: number, out: ByteWriter): { count: number; clears: number[] } | null {
  const clear = 1 << min;
  const eoi = clear + 1;
  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4097);
  let next = eoi + 1;
  let width = min + 1;
  let prev = -1;
  let first = 0;
  let acc = 0;
  let nb = 0;
  let p = 0;
  let count = 0;
  const clears: number[] = [];
  for (;;) {
    while (nb < width) {
      if (p >= src.length) return null;
      acc |= src[p++] << nb;
      nb += 8;
    }
    const code = acc & ((1 << width) - 1);
    acc >>>= width;
    nb -= width;
    if (code === clear) {
      clears.push(count);
      next = eoi + 1;
      width = min + 1;
      prev = -1;
      continue;
    }
    if (code === eoi) return { count, clears };
    if (code > next || (code === next && prev < 0)) return null;
    let c = code === next ? prev : code;
    let top = 0;
    while (c >= clear) {
      stack[top++] = suffix[c];
      c = prefix[c];
    }
    first = c;
    stack[top++] = c;
    const extra = code === next;
    while (top) {
      out.byte(stack[--top]);
      count++;
    }
    if (extra) {
      out.byte(first);
      count++;
    }
    if (count > MAX_PIXELS) return null;
    if (prev >= 0 && next < 4096) {
      prefix[next] = prev;
      suffix[next] = first;
      next++;
      if (next === 1 << width && width < 12) width++;
    }
    prev = code;
  }
}

function lzwEncode(px: Uint8Array, min: number, clears: number[]): Uint8Array {
  const clear = 1 << min;
  const out = new ByteWriter((px.length >> 1) + 16);
  const dict = new Map<number, number>();
  let next = clear + 2;
  let width = min + 1;
  let acc = 0;
  let nb = 0;
  let c = 0;
  const emit = (code: number) => {
    acc |= code << nb;
    nb += width;
    while (nb >= 8) {
      out.byte(acc & 255);
      acc >>>= 8;
      nb -= 8;
    }
  };
  const reset = () => {
    emit(clear);
    dict.clear();
    next = clear + 2;
    width = min + 1;
  };
  while (c < clears.length && clears[c] === 0) {
    reset();
    c++;
  }
  if (px.length) {
    let pre = px[0];
    for (let i = 1; i < px.length; i++) {
      const k = px[i];
      const key = (pre << 8) | k;
      const hit = dict.get(key);
      if (hit !== undefined) {
        pre = hit;
        continue;
      }
      emit(pre);
      if (next < 4096) {
        dict.set(key, next);
        if (next === 1 << width && width < 12) width++;
        next++;
      }
      if (clears[c] === i) {
        reset();
        c++;
      }
      pre = k;
    }
    emit(pre);
    if (next < 4096 && next === 1 << width && width < 12) width++;
  }
  emit(clear + 1);
  if (nb) out.byte(acc & 255);
  return out.result();
}

export const isGif = (d: Uint8Array) => d.length > 32 && d[0] === 0x47 && d[1] === 0x49 && d[2] === 0x46 && d[3] === 0x38;

export function gifEncode(d: Uint8Array, inner: Inner): Uint8Array | null {
  if (!isGif(d)) return null;
  const table = (flags: number) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  const skeleton = new ByteWriter(1024);
  const pixels = new ByteWriter(d.length * 3);
  const frames: Frame[] = [];
  let copied = 0;
  let p = 13 + table(d[10]);
  while (p < d.length) {
    const tag = d[p];
    if (tag === 0x21) {
      p += 2;
      while (p < d.length && d[p]) p += d[p] + 1;
      p++;
    } else if (tag === 0x2c) {
      if (p + 11 > d.length) return null;
      const width = d[p + 5] | (d[p + 6] << 8);
      p += 10 + table(d[p + 9]);
      const min = d[p++];
      if (min < 2 || min > 8) return null;
      const begin = p;
      const blocks: number[] = [];
      const stream = new ByteWriter(1024);
      while (p < d.length && d[p]) {
        if (p + 1 + d[p] > d.length) return null;
        blocks.push(d[p]);
        stream.bytes(d.subarray(p + 1, p + 1 + d[p]));
        p += d[p] + 1;
      }
      if (p >= d.length) return null;
      const before = pixels.pos;
      const res = lzwDecode(stream.result(), min, pixels);
      if (!res) return null;
      if (!bytesEqual(lzwEncode(pixels.buf.subarray(before, pixels.pos), min, res.clears), stream.result())) return null;
      skeleton.bytes(d.subarray(copied, begin));
      copied = p;
      frames.push({ at: skeleton.pos, min, width, count: res.count, clears: res.clears, blocks });
    } else break;
  }
  if (!frames.length) return null;
  skeleton.bytes(d.subarray(copied));

  const w = new ByteWriter(d.length);
  w.varint(frames.length);
  for (const f of frames) {
    w.varint(f.at);
    w.byte(f.min);
    w.varint(f.count);
    w.varint(f.clears.length);
    let last = 0;
    for (const c of f.clears) {
      w.varint(c - last);
      last = c;
    }
    const regular = f.blocks.slice(0, -1).every((b) => b === 255);
    w.byte(regular ? 1 : 0);
    w.varint(f.blocks.length);
    if (regular) w.byte(f.blocks[f.blocks.length - 1] ?? 0);
    else for (const b of f.blocks) w.byte(b);
  }
  for (const blob of [inner.pack(skeleton.result()), inner.pack(pixels.result(), frames[0].width)]) {
    w.varint(blob.length);
    w.bytes(blob);
  }
  return w.result();
}

export function gifDecode(payload: Uint8Array, n: number, inner: Inner): Uint8Array {
  const r = new ByteReader(payload);
  const count = r.varint();
  if (count > n) throw new NovaError("Corrupt GIF record");
  const frames: Omit<Frame, "width">[] = [];
  for (let i = 0; i < count; i++) {
    const at = r.varint();
    const min = r.byte();
    const px = r.varint();
    const nc = r.varint();
    if (nc > n * 8) throw new NovaError("Corrupt GIF record");
    let last = 0;
    const clears = Array.from({ length: nc }, () => (last += r.varint()));
    const regular = r.byte();
    const nb = r.varint();
    if (nb > n) throw new NovaError("Corrupt GIF record");
    let blocks: number[];
    if (regular) {
      const tail = r.byte();
      blocks = new Array(nb).fill(255);
      if (nb) blocks[nb - 1] = tail;
    } else blocks = Array.from({ length: nb }, () => r.byte());
    frames.push({ at, min, count: px, clears, blocks });
  }
  const skeleton = inner.unpack(r.bytes(r.varint()));
  const pixels = inner.unpack(r.bytes(r.varint()));
  const out = new ByteWriter(n);
  let used = 0;
  let px = 0;
  for (const f of frames) {
    out.bytes(skeleton.subarray(used, f.at));
    used = f.at;
    const stream = lzwEncode(pixels.subarray(px, px + f.count), f.min, f.clears);
    px += f.count;
    let s = 0;
    for (const b of f.blocks) {
      out.byte(b);
      out.bytes(stream.subarray(s, s + b));
      s += b;
    }
  }
  out.bytes(skeleton.subarray(used));
  return out.result();
}

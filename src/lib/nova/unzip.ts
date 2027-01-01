/**
 * Open a .zip so that its members can be compressed together (solid) with the NOVA models.
 * Returns null when the archive cannot be fully and safely opened (encrypted, ZIP64, unusual
 * methods, checksum mismatch) - the caller then keeps the .zip as an ordinary file.
 */
import { inflate } from "./deflate";
import { crc32 } from "./util";

export interface ZipMember {
  name: string;
  data: Uint8Array;
}

const MAX_TOTAL = 1 << 30;

export function unzip(d: Uint8Array): ZipMember[] | null {
  const u16 = (o: number) => d[o] | (d[o + 1] << 8);
  const u32 = (o: number) => (u16(o) | (u16(o + 2) << 16)) >>> 0;
  let end = d.length - 22;
  while (end >= 0 && end > d.length - 22 - 65536 && u32(end) !== 0x06054b50) end--;
  if (end < 0 || u32(end) !== 0x06054b50) return null;
  const count = u16(end + 10);
  let p = u32(end + 16);
  if (count === 0 || count === 0xffff || p === 0xffffffff) return null;
  const out: ZipMember[] = [];
  let total = 0;
  try {
    for (let i = 0; i < count; i++) {
      if (p + 46 > d.length || u32(p) !== 0x02014b50) return null;
      const flags = u16(p + 8);
      const method = u16(p + 10);
      const crc = u32(p + 16);
      const csize = u32(p + 20);
      const usize = u32(p + 24);
      const nameLen = u16(p + 28);
      const local = u32(p + 42);
      const name = new TextDecoder().decode(d.subarray(p + 46, p + 46 + nameLen));
      p += 46 + nameLen + u16(p + 30) + u16(p + 32);
      if (name.endsWith("/")) continue;
      total += usize;
      if (flags & 1 || (method !== 0 && method !== 8) || total > MAX_TOTAL || u32(local) !== 0x04034b50) return null;
      const start = local + 30 + u16(local + 26) + u16(local + 28);
      if (start + csize > d.length) return null;
      const body = d.subarray(start, start + csize);
      const data = method === 0 ? body.slice() : inflate(body, usize + 1).data.slice();
      if (data.length !== usize || crc32(data) !== crc) return null;
      out.push({ name, data });
    }
  } catch {
    return null;
  }
  return out.length ? out : null;
}

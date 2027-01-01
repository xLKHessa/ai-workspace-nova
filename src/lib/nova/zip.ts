/** Minimal stored (uncompressed) ZIP writer: the browser's way of handing over a whole folder. */
import { ByteWriter, NovaError, crc32 } from "./util";

export function makeZip(files: { name: string; data: Uint8Array }[], root: string): Uint8Array {
  const enc = new TextEncoder();
  const out = new ByteWriter(files.reduce((s, f) => s + f.data.length + 256, 64));
  const u16 = (w: ByteWriter, v: number) => {
    w.byte(v & 255);
    w.byte((v >>> 8) & 255);
  };
  const central = new ByteWriter(1024);
  if (files.length > 0xffff) throw new NovaError("Too many files for a ZIP download - use the CLI");
  for (const f of files) {
    const name = enc.encode(`${root}/${f.name}`);
    const crc = crc32(f.data);
    const offset = out.pos;
    // version, flags (UTF-8 names), method 0, time, date (1980-01-01)
    const common = (w: ByteWriter) => {
      for (const v of [20, 0x0800, 0, 0, 0x21]) u16(w, v);
      w.u32(crc);
      w.u32(f.data.length);
      w.u32(f.data.length);
      u16(w, name.length);
      u16(w, 0);
    };
    out.u32(0x04034b50);
    common(out);
    out.bytes(name);
    out.bytes(f.data);
    central.u32(0x02014b50);
    u16(central, 20);
    common(central);
    for (let i = 0; i < 3; i++) u16(central, 0);
    central.u32(0);
    central.u32(offset);
    central.bytes(name);
  }
  const start = out.pos;
  out.bytes(central.result());
  out.u32(0x06054b50);
  for (const v of [0, 0, files.length, files.length]) u16(out, v);
  out.u32(central.pos);
  out.u32(start);
  u16(out, 0);
  return out.result();
}

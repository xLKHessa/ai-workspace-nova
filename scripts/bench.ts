/**
 * v0.3 benchmark: every level on every file, with gzip/brotli (Node zlib) as measurement baselines only.
 *   npx tsx scripts/bench.ts FILE [FILE...]
 */
import fs from "node:fs";
import zlib from "node:zlib";
import { compress, decompress, type Level } from "../src/lib/nova/archive";
import { bytesEqual } from "../src/lib/nova/util";

const files = process.argv.slice(2);
if (!files.length) {
  console.log("usage: npx tsx scripts/bench.ts FILE [FILE...]");
  process.exit(1);
}
const pct = (s: number, o: number) => (o ? (100 - (100 * s) / o).toFixed(1) + "%" : "-");
console.log("file".padEnd(22), "orig".padStart(9), "fast".padStart(9), "balanced".padStart(9), "max".padStart(9), " gzip9".padStart(9), "brotli".padStart(9), "  enc ms (f/b/m)  ok");
for (const f of files) {
  const data = new Uint8Array(fs.readFileSync(f));
  const sizes: number[] = [];
  const times: number[] = [];
  let ok = true;
  for (const level of ["fast", "balanced", "max"] as Level[]) {
    const t = Date.now();
    const { archive } = compress(data, { level, verify: false });
    times.push(Date.now() - t);
    sizes.push(archive.length);
    ok = ok && bytesEqual(decompress(archive).data, data);
  }
  const gz = zlib.gzipSync(data, { level: 9 }).length;
  const br = zlib.brotliCompressSync(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_LGWIN]: 24 } }).length;
  console.log(
    f.split("/").pop()!.slice(0, 22).padEnd(22), String(data.length).padStart(9), ...sizes.map((s) => (String(s) + " " + pct(s, data.length)).padStart(9)),
    (String(gz)).padStart(9), String(br).padStart(9), " ", times.join("/"), ok ? "yes" : "NO!",
  );
}

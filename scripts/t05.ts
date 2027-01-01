import fs from "node:fs";
import { compress, decompress } from "../src/lib/nova/archive";
import { expandZips, packFiles, unpack } from "../src/lib/nova/nova";
import { bytesEqual } from "../src/lib/nova/util";
for (const f of process.argv.slice(2)) {
  const d = new Uint8Array(fs.readFileSync(f));
  const t = Date.now();
  const { archive, report } = compress(d, { level: "max" });
  const ok = report.verified && bytesEqual(decompress(archive).data, d);
  console.log(f.split("/").pop(), d.length, "->", archive.length, (report.reduction * 100).toFixed(1) + "%", report.chosen, ok ? "OK" : "FAIL", Date.now() - t, "ms");
  if (f.endsWith(".zip")) {
    const x = expandZips([{ name: "a.zip", data: d }]);
    const a = packFiles(x.files, { level: "max" });
    const back = unpack(a, "a.nova");
    console.log("  extracted:", x.files.length, "files ->", a.length, back.files.length === x.files.length && back.files.every((b, i) => bytesEqual(b.data, x.files[i].data)) ? "OK" : "FAIL");
  }
}

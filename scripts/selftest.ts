import { runSelfTests } from "../src/lib/nova/selftest";

const t = Date.now();
const results = runSelfTests();
const failed = results.filter((r) => !r.ok);
for (const f of failed) console.log("FAIL", f.name, f.detail);
console.log(`${results.length - failed.length}/${results.length} passed in ${Date.now() - t} ms`);
process.exit(failed.length ? 1 : 0);

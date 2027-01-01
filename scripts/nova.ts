/**
 * NOVA command line.
 *   npx tsx scripts/nova.ts c [-l fast|balanced|max] [-o out.nova] PATH...
 *   npx tsx scripts/nova.ts x ARCHIVE.nova [-d DIR]     one file -> that file; many -> a folder
 *   npx tsx scripts/nova.ts l ARCHIVE.nova
 */
import fs from "node:fs";
import path from "node:path";
import { inspectArchive, type Level } from "../src/lib/nova/archive";
import { inspectBundle, isBundle, type BatchInput } from "../src/lib/nova/batch";
import { archiveNameFor, packFiles, stemOf, unpack } from "../src/lib/nova/nova";

const USAGE = "usage: nova c [-l fast|balanced|max] [-o out.nova] PATH... | nova x ARCHIVE [-d DIR] | nova l ARCHIVE";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function collect(target: string, rel: string, out: BatchInput[]) {
  const st = fs.lstatSync(target);
  if (st.isDirectory()) for (const e of fs.readdirSync(target).sort()) collect(path.join(target, e), `${rel}/${e}`, out);
  else if (st.isFile()) out.push({ name: rel, data: new Uint8Array(fs.readFileSync(target)) });
  else console.warn(`skipped (not a regular file): ${target}`);
}

/** Never overwrite: "name (2).ext" */
function freePath(p: string): string {
  const ext = path.extname(p);
  let out = p;
  for (let i = 2; fs.existsSync(out); i++) out = `${p.slice(0, p.length - ext.length)} (${i})${ext}`;
  return out;
}

const args = process.argv.slice(2);
const command = args.shift();
const option = (flag: string) => {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const [, value] = args.splice(i, 2);
  return value ?? fail(USAGE);
};

if (command === "c") {
  const level = (option("-l") ?? "max") as Level;
  if (!["fast", "balanced", "max"].includes(level)) fail(USAGE);
  const out = option("-o");
  if (!args.length) fail(USAGE);
  const files: BatchInput[] = [];
  for (const a of args) collect(a, path.basename(path.resolve(a)), files);
  if (!files.length) fail("No files found");
  const archive = packFiles(files, { level, onTask: (d, t, label) => console.log(`[${d}/${t}] ${label}`) });
  const target = out ?? freePath(args.length === 1 ? `${path.basename(path.resolve(args[0]))}.nova` : archiveNameFor(files.map((f) => f.name)));
  fs.writeFileSync(target, archive);
  const total = files.reduce((s, f) => s + f.data.length, 0);
  console.log(`${target}: ${files.length} file(s), ${total} -> ${archive.length} bytes (${total ? ((1 - archive.length / total) * 100).toFixed(1) : 0}% smaller)`);
} else if (command === "x") {
  const dir = option("-d") ?? ".";
  const source = args[0] ?? fail(USAGE);
  const { folder, files } = unpack(new Uint8Array(fs.readFileSync(source)), path.basename(source));
  fs.mkdirSync(dir, { recursive: true });
  const root = folder ? freePath(path.join(dir, stemOf(source))) : dir;
  for (const f of files) {
    const target = folder ? path.join(root, f.name) : freePath(path.join(root, f.name));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.data, { flag: "wx" });
    console.log(target);
  }
} else if (command === "l") {
  const source = args[0] ?? fail(USAGE);
  const data = new Uint8Array(fs.readFileSync(source));
  if (isBundle(data)) for (const e of inspectBundle(data).entries) console.log(`${String(e.size).padStart(12)}  ${e.name}`);
  else {
    const i = inspectArchive(data);
    console.log(`${String(i.originalLength).padStart(12)}  ${i.name ?? stemOf(source)}  [${i.methodName}]`);
  }
} else fail(USAGE);

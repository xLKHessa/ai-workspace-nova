/**
 * NOVA v0.3 - batch compression ("NOVB" bundle).
 *
 * A bundle stores many files in one container:
 *   - exact duplicates are detected (CRC32 + size + bytes) and stored once,
 *   - in SOLID mode small text-like files are concatenated into groups so the model keeps learning
 *     across file boundaries (big win for source trees, logs, JSON, CSV),
 *   - media / packed files always get their own group so image / audio / JPEG models apply,
 *   - every group is a normal NOVA archive (verified, CRC sealed), so a bundle is as safe as a
 *     single archive and groups can be compressed IN PARALLEL (see the worker pool in the UI).
 *
 * Layout:
 *   "NOVB" | version(1) | flags(1) | fileCount | groupCount
 *   per file : nameLen, name, size, crc32(u32), group, offsetInGroup
 *   indexCrc u32 (CRC32 of everything above)
 *   per group: archiveLength, NOVA archive bytes
 */
import { analyze } from "./analyzer";
import { NOVA_BUNDLE_FORMAT, compress, decompress, type CompressReport, type Level } from "./archive";
import { ByteReader, ByteWriter, NovaError, bytesEqual, crc32 } from "./util";
import { detectPcm } from "./audio";
import { isGif } from "./gif";
import { detectRaster } from "./image";
import { looksLikeContainer } from "./precomp";

/** v0.4 bundles share the .nova magic ("NOVA" + format 3); v0.3 "NOVB" bundles are still readable. */
export const BUNDLE_MAGIC = [0x4e, 0x4f, 0x56, 0x41];
const LEGACY_MAGIC = [0x4e, 0x4f, 0x56, 0x42];
export const SOLID_GROUP_CAP = 24 << 20;
export const SOLID_FILE_CAP = 4 << 20;

export interface BatchInput {
  name: string;
  data: Uint8Array;
}

export interface BatchTask {
  id: number;
  /** display name of the unit (file name or "solid group N") */
  label: string;
  data: Uint8Array;
  members: number[];
}

export interface BatchPlan {
  tasks: BatchTask[];
  /** per input file: which task and where inside it */
  locations: { task: number; offset: number; duplicateOf: number | null }[];
  duplicates: number;
  dedupedBytes: number;
}

export interface BundleEntry {
  name: string;
  size: number;
  crc: number;
  group: number;
  offset: number;
}

export interface BundleInfo {
  entries: BundleEntry[];
  groups: number;
  total: number;
  indexBytes: number;
}

function ext(name: string): string {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i + 1).toLowerCase();
}

/** Decide how files are grouped. Pure function of the inputs; does not compress anything. */
export function planBatch(files: BatchInput[], opts: { solid?: boolean } = {}): BatchPlan {
  const n = files.length;
  const crcs = files.map((f) => crc32(f.data));
  const locations: BatchPlan["locations"] = new Array(n);
  const owner = new Map<string, number>();
  const unique: number[] = [];
  let duplicates = 0;
  let dedupedBytes = 0;
  for (let i = 0; i < n; i++) {
    const key = crcs[i] + ":" + files[i].data.length;
    const o = owner.get(key);
    if (o !== undefined && bytesEqual(files[o].data, files[i].data)) {
      locations[i] = { task: -1, offset: 0, duplicateOf: o };
      duplicates++;
      dedupedBytes += files[i].data.length;
    } else {
      owner.set(key, i);
      unique.push(i);
    }
  }

  const tasks: BatchTask[] = [];
  const solidCandidates: number[] = [];
  const single = (i: number) => {
    const id = tasks.length;
    tasks.push({ id, label: files[i].name, data: files[i].data, members: [i] });
    locations[i] = { task: id, offset: 0, duplicateOf: null };
  };
  for (const i of unique) {
    const f = files[i];
    if (!opts.solid || f.data.length === 0 || f.data.length > SOLID_FILE_CAP || looksLikeContainer(f.data) || isGif(f.data) || detectRaster(f.data) || detectPcm(f.data)) {
      single(i);
      continue;
    }
    const a = analyze(f.data);
    const textLike = ["text", "source-code", "log", "csv", "structured-text", "database"].includes(a.family);
    if (textLike || (a.family === "binary" && !a.media) || a.family === "executable") solidCandidates.push(i);
    else single(i);
  }

  // similar files next to each other: sort by extension then name
  solidCandidates.sort((a, b) => {
    const ea = ext(files[a].name);
    const eb = ext(files[b].name);
    return ea === eb ? (files[a].name < files[b].name ? -1 : 1) : ea < eb ? -1 : 1;
  });
  let group: number[] = [];
  let size = 0;
  const flush = () => {
    if (group.length === 0) return;
    if (group.length === 1) {
      single(group[0]);
    } else {
      const id = tasks.length;
      const data = new Uint8Array(size);
      let off = 0;
      for (const i of group) {
        data.set(files[i].data, off);
        locations[i] = { task: id, offset: off, duplicateOf: null };
        off += files[i].data.length;
      }
      tasks.push({ id, label: `solid group ${id + 1} (${group.length} files)`, data, members: group.slice() });
    }
    group = [];
    size = 0;
  };
  for (const i of solidCandidates) {
    if (size + files[i].data.length > SOLID_GROUP_CAP) flush();
    group.push(i);
    size += files[i].data.length;
  }
  flush();

  for (let i = 0; i < n; i++) {
    const d = locations[i].duplicateOf;
    if (d !== null) locations[i] = { ...locations[locations[d].duplicateOf ?? d], duplicateOf: d };
  }
  return { tasks, locations, duplicates, dedupedBytes };
}

/** Build the bundle from the planned tasks' compressed archives (index = task id). */
export function assembleBundle(files: BatchInput[], plan: BatchPlan, archives: Uint8Array[]): Uint8Array {
  if (archives.length !== plan.tasks.length) throw new NovaError("Missing task archives");
  const w = new ByteWriter(1024);
  for (const b of BUNDLE_MAGIC) w.byte(b);
  w.byte(NOVA_BUNDLE_FORMAT);
  w.byte(0);
  w.varint(files.length);
  w.varint(archives.length);
  files.forEach((f, i) => {
    const nb = new TextEncoder().encode(f.name).subarray(0, 4096);
    w.varint(nb.length);
    w.bytes(nb);
    w.varint(f.data.length);
    w.u32(crc32(f.data));
    w.varint(plan.locations[i].task);
    w.varint(plan.locations[i].offset);
  });
  w.u32(crc32(w.buf.subarray(0, w.pos)));
  for (const a of archives) {
    w.varint(a.length);
    w.bytes(a);
  }
  return w.result();
}

function readIndex(bundle: Uint8Array): { entries: BundleEntry[]; groups: number; r: ByteReader } {
  const r = new ByteReader(bundle);
  if (!isBundle(bundle)) throw new NovaError("Not a multi-file NOVA archive");
  r.bytes(5);
  r.byte();
  const count = r.varint();
  const groups = r.varint();
  if (count > 1 << 22 || groups > 1 << 22) throw new NovaError("Implausible bundle index");
  const entries: BundleEntry[] = [];
  for (let i = 0; i < count; i++) {
    const name = new TextDecoder().decode(r.bytes(r.varint()));
    const size = r.varint();
    const crc = r.u32();
    const group = r.varint();
    const offset = r.varint();
    if (group >= groups && size > 0) throw new NovaError("Bundle index references a missing group");
    entries.push({ name, size, crc, group, offset });
  }
  const end = r.pos;
  if (crc32(bundle.subarray(0, end)) !== r.u32()) throw new NovaError("Bundle index checksum mismatch - bundle is damaged");
  return { entries, groups, r };
}

/** Parse the index and slice out the per-group archives without decompressing anything. */
export function readBundle(bundle: Uint8Array): { entries: BundleEntry[]; archives: Uint8Array[] } {
  const { entries, groups, r } = readIndex(bundle);
  const archives: Uint8Array[] = [];
  for (let g = 0; g < groups; g++) archives.push(r.bytes(r.varint()));
  return { entries, archives };
}

/** Cut one entry out of its decoded group and check its integrity. */
export function sliceEntry(e: BundleEntry, group: Uint8Array | null): Uint8Array {
  const data = e.size > 0 && group ? group.slice(e.offset, e.offset + e.size) : new Uint8Array(0);
  if (data.length !== e.size || crc32(data) !== e.crc) throw new NovaError(`File "${e.name}" failed its integrity check`);
  return data;
}

export function inspectBundle(bundle: Uint8Array): BundleInfo {
  const { entries, groups, r } = readIndex(bundle);
  return { entries, groups, total: bundle.length, indexBytes: r.pos };
}

export function isBundle(d: Uint8Array): boolean {
  if (d.length <= 5) return false;
  if (BUNDLE_MAGIC.every((b, i) => d[i] === b)) return d[4] === NOVA_BUNDLE_FORMAT;
  return d[4] === 1 && LEGACY_MAGIC.every((b, i) => d[i] === b);
}

/** Extract every file (or the subset named in `only`). Groups are decoded once each. */
export function extractBundle(bundle: Uint8Array, only?: Set<number>, onGroup?: (done: number, total: number) => void): BatchInput[] {
  const { entries, groups, r } = readIndex(bundle);
  const archives: Uint8Array[] = [];
  for (let g = 0; g < groups; g++) archives.push(r.bytes(r.varint()));
  const needed = new Set<number>();
  entries.forEach((e, i) => {
    if ((!only || only.has(i)) && e.size > 0) needed.add(e.group);
  });
  const cache = new Map<number, Uint8Array>();
  let done = 0;
  const out: BatchInput[] = [];
  entries.forEach((e, i) => {
    if (only && !only.has(i)) return;
    let data = new Uint8Array(0);
    if (e.size > 0) {
      let g = cache.get(e.group);
      if (!g) {
        g = decompress(archives[e.group]).data;
        cache.set(e.group, g);
        onGroup?.(++done, needed.size);
      }
      data = g.slice(e.offset, e.offset + e.size);
    }
    if (data.length !== e.size || crc32(data) !== e.crc) throw new NovaError(`File "${e.name}" failed its integrity check`);
    out.push({ name: e.name, data });
  });
  return out;
}

export interface BatchReport {
  files: number;
  originalSize: number;
  bundleSize: number;
  reduction: number;
  duplicates: number;
  dedupedBytes: number;
  groups: number;
  totalMs: number;
  tasks: { label: string; originalSize: number; archiveSize: number; chosen: string; ms: number; verified: boolean | null; report: CompressReport }[];
}

/** Sequential convenience API (Node CLI, tests). The UI runs the same plan on a worker pool. */
export function compressBatch(
  files: BatchInput[],
  opts: { level?: Level; solid?: boolean; verify?: boolean; onTask?: (done: number, total: number, label: string) => void } = {},
): { bundle: Uint8Array; report: BatchReport } {
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  const plan = planBatch(files, { solid: opts.solid });
  const archives: Uint8Array[] = [];
  const tasks: BatchReport["tasks"] = [];
  plan.tasks.forEach((t, i) => {
    const { archive, report } = compress(t.data, { level: opts.level, name: t.members.length === 1 ? t.label : undefined, verify: opts.verify });
    archives.push(archive);
    tasks.push({ label: t.label, originalSize: t.data.length, archiveSize: archive.length, chosen: report.chosen, ms: report.totalMs, verified: report.verified, report });
    opts.onTask?.(i + 1, plan.tasks.length, t.label);
  });
  const bundle = assembleBundle(files, plan, archives);
  const originalSize = files.reduce((s, f) => s + f.data.length, 0);
  const t1 = typeof performance !== "undefined" ? performance.now() : Date.now();
  return {
    bundle,
    report: {
      files: files.length, originalSize, bundleSize: bundle.length, reduction: originalSize ? 1 - bundle.length / originalSize : 0,
      duplicates: plan.duplicates, dedupedBytes: plan.dedupedBytes, groups: plan.tasks.length, totalMs: t1 - t0, tasks,
    },
  };
}

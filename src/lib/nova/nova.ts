/**
 * The .nova format as users see it.
 *
 *  - one file in  -> a single-file .nova      -> restores as that file, no folder
 *  - many files in -> a multi-file .nova      -> restores into a folder
 *
 * Both start with the "NOVA" magic. Older NOVB bundles and v1 / v2 archives remain readable.
 */
import { compress, decompress, type Level } from "./archive";
import { unzip } from "./unzip";
import { compressBatch, extractBundle, isBundle, type BatchInput } from "./batch";

export interface Restored {
  /** true when the files belong inside a new folder */
  folder: boolean;
  files: BatchInput[];
}

export const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? "file";

/** Turn a stored name into a relative path that cannot escape the output folder. */
export function safePath(name: string): string {
  const parts = name
    .split(/[\\/]/)
    .map((p) => p.replace(/[\u0000-\u001f<>:"|?*]/g, "_").replace(/[. ]+$/, ""))
    .filter((p) => p !== "" && p !== "." && p !== "..")
    .map((p) => (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(p) ? `_${p}` : p));
  return parts.join("/") || "file";
}

/** Sanitise names and number duplicates so that no file silently overwrites another. */
export function uniqueNames(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((n) => {
    const safe = safePath(n);
    const slash = safe.lastIndexOf("/");
    const dot = safe.lastIndexOf(".");
    const cut = dot > slash + 1 ? dot : safe.length;
    let out = safe;
    for (let i = 2; used.has(out.toLowerCase()); i++) out = `${safe.slice(0, cut)} (${i})${safe.slice(cut)}`;
    used.add(out.toLowerCase());
    return out;
  });
}

export const stemOf = (archiveName: string) => safePath(baseName(archiveName)).replace(/\.(nova|novb)$/i, "") || "restored";

/**
 * Replace every .zip that can be opened safely with its members (folder named after the zip), so they
 * are compressed solid with the NOVA models. Restoring gives back the files, not the original .zip.
 */
export function expandZips(files: BatchInput[], depth = 0): { files: BatchInput[]; opened: number } {
  const out: BatchInput[] = [];
  let opened = 0;
  for (const f of files) {
    const members = depth < 3 && /\.zip$/i.test(f.name) ? unzip(f.data) : null;
    if (!members) {
      out.push(f);
      continue;
    }
    const folder = f.name.replace(/\.zip$/i, "");
    const inner = expandZips(members.map((m) => ({ name: `${folder}/${safePath(m.name)}`, data: m.data })), depth + 1);
    out.push(...inner.files);
    opened += 1 + inner.opened;
  }
  return { files: out, opened };
}

/** Name of the .nova file for a set of inputs. */
export function archiveNameFor(names: string[]): string {
  if (names.length === 1) return `${baseName(names[0])}.nova`;
  const roots = new Set(names.map((n) => (n.includes("/") ? n.split("/")[0] : "")));
  const root = roots.size === 1 ? [...roots][0] : "";
  return `${root || "archive"}.nova`;
}

export function packFiles(files: BatchInput[], opts: { level?: Level; solid?: boolean; onTask?: (done: number, total: number, label: string) => void } = {}): Uint8Array {
  if (!files.length) throw new Error("Nothing to compress");
  if (files.length === 1) return compress(files[0].data, { level: opts.level, name: baseName(files[0].name) }).archive;
  return compressBatch(files, { level: opts.level, solid: opts.solid ?? true, onTask: opts.onTask }).bundle;
}

/** Decide the output layout for already decoded entries. */
export function layoutRestored(entries: BatchInput[], archiveName: string): Restored {
  if (entries.length === 1) return { folder: false, files: [{ name: safePath(baseName(entries[0].name)), data: entries[0].data }] };
  const names = uniqueNames(entries.map((e) => e.name));
  // avoid folder/folder/... when the archive is named after the folder that was compressed
  const prefix = `${stemOf(archiveName)}/`;
  const strip = names.every((n) => n.startsWith(prefix)) ? prefix.length : 0;
  return { folder: true, files: entries.map((e, i) => ({ name: names[i].slice(strip), data: e.data })) };
}

export function unpack(archive: Uint8Array, archiveName = "restored.nova"): Restored {
  if (isBundle(archive)) return layoutRestored(extractBundle(archive), archiveName);
  const { data, info } = decompress(archive);
  return layoutRestored([{ name: info.name || stemOf(archiveName), data }], archiveName);
}

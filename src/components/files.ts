import { makeZip } from "../lib/nova/zip";
import { stemOf, type Restored } from "../lib/nova/nova";

export type Unpacked = Restored & { source: string };
export interface Picked {
  file: File;
  path: string;
}

export function download(name: string, bytes: Uint8Array) {
  const url = URL.createObjectURL(new Blob([bytes.slice().buffer as ArrayBuffer], { type: "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** one file -> the file itself; several -> a ZIP holding one folder */
export function deliver(u: Unpacked) {
  if (!u.folder) download(u.files[0].name, u.files[0].data);
  else download(`${stemOf(u.source)}.zip`, makeZip(u.files, stemOf(u.source)));
}

type DirPicker = (opts: { mode: "readwrite" }) => Promise<FileSystemDirectoryHandle>;

export async function saveAsFolder(u: Unpacked) {
  const picker = (window as unknown as { showDirectoryPicker: DirPicker }).showDirectoryPicker;
  const parent = await picker({ mode: "readwrite" });
  // never merge into an existing folder
  let name = stemOf(u.source);
  for (let i = 2; ; i++) {
    try {
      await parent.getDirectoryHandle(name);
      name = `${stemOf(u.source)} (${i})`;
    } catch (e) {
      if ((e as DOMException).name === "TypeMismatchError") name = `${stemOf(u.source)} (${i})`;
      else break;
    }
  }
  const root = await parent.getDirectoryHandle(name, { create: true });
  for (const f of u.files) {
    const parts = f.name.split("/");
    let dir = root;
    for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true });
    const handle = await dir.getFileHandle(parts[parts.length - 1], { create: true });
    const out = await handle.createWritable();
    await out.write(f.data.slice().buffer as ArrayBuffer);
    await out.close();
  }
}

/** Files dropped from the desktop, including whole folders. */
export async function filesFromDrop(dt: DataTransfer): Promise<Picked[]> {
  const entries = Array.from(dt.items, (i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => !!e);
  if (!entries.length) return Array.from(dt.files, (file) => ({ file, path: file.name }));
  const out: Picked[] = [];
  const visit = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
      out.push({ file, path: prefix + entry.name });
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) break;
      for (const child of batch) await visit(child, `${prefix}${entry.name}/`);
    }
  };
  for (const e of entries) await visit(e, "");
  return out;
}

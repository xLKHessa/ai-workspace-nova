import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import type { Level } from "../lib/nova/archive";
import { assembleBundle, isBundle, planBatch, readBundle, sliceEntry, type BatchInput } from "../lib/nova/batch";
import { archiveNameFor, baseName, expandZips, layoutRestored, stemOf } from "../lib/nova/nova";
import { NovaPool } from "../lib/nova/pool";
import { deliver, download, filesFromDrop, saveAsFolder, type Picked, type Unpacked } from "./files";
import { fmtBytes, fmtMs, saved } from "./format";
import { HistoryPanel, useHistory } from "./History";

interface Row {
  id: number;
  label: string;
  originalSize: number;
  compressedSize?: number;
  engine?: string;
  fraction: number;
  message: string;
  compare: Partial<Record<Level, number>>;
}

interface Packed {
  name: string;
  data: Uint8Array;
  files: number;
  originalSize: number;
  duplicates: number;
  zips: number;
  ms: number;
  verified: boolean;
}

type Tab = "compress" | "restore";

const LEVELS: { id: Level; title: string; blurb: string }[] = [
  { id: "fast", title: "Fast", blurb: "LZR engine, shallow search. Quick light models for media." },
  { id: "balanced", title: "Balanced", blurb: "Deep LZR + light NOVA-CM5 context mixing." },
  { id: "max", title: "Maximum", blurb: "Exhaustive LZR + full CM5, segment and media models." },
];

const WORKERS = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));

function Check({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: string }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-300">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="size-3.5 accent-sky-500" />
      {children}
    </label>
  );
}

const primaryBtn = "rounded-lg bg-cyan-400 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-cyan-300";
const ghostBtn = "rounded-lg border border-white/15 bg-white/[0.02] px-4 py-2 text-sm text-slate-200 transition hover:border-white/30";

export default function Lab() {
  const [tab, setTab] = useState<Tab>("compress");
  const [level, setLevel] = useState<Level>("max");
  const [solid, setSolid] = useState(true);
  const [verify, setVerify] = useState(true);
  const [compare, setCompare] = useState(false);
  const [openZips, setOpenZips] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [packed, setPacked] = useState<Packed | null>(null);
  const [restored, setRestored] = useState<Unpacked[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [drag, setDrag] = useState(false);
  const poolRef = useRef<NovaPool | null>(null);
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const history = useHistory();
  const { record } = history;
  const canPickFolder = "showDirectoryPicker" in window && window.self === window.top;

  useEffect(() => {
    // a file dropped next to the drop zone must not navigate the (desktop) window away
    const stop = (e: Event) => e.preventDefault();
    window.addEventListener("dragover", stop);
    window.addEventListener("drop", stop);
    return () => {
      window.removeEventListener("dragover", stop);
      window.removeEventListener("drop", stop);
      poolRef.current?.terminate();
    };
  }, []);

  const newPool = () => {
    poolRef.current?.terminate();
    poolRef.current = new NovaPool(WORKERS);
    return poolRef.current;
  };

  const patch = (id: number, p: Partial<Row>) => setRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...p } : r)));

  const compressFiles = useCallback(
    async (originals: BatchInput[]) => {
      const start = performance.now();
      const expanded = openZips ? expandZips(originals) : { files: originals, opened: 0 };
      let inputs = expanded.files;
      const single = inputs.length === 1;
      if (single) inputs = [{ name: baseName(inputs[0].name), data: inputs[0].data }];
      const plan = planBatch(inputs, { solid: solid && !single });
      setRows(plan.tasks.map((t) => ({ id: t.id, label: t.label, originalSize: t.data.length, fraction: 0, message: "Queued", compare: {} })));
      const pool = newPool();
      const archives: Uint8Array[] = new Array(plan.tasks.length);
      let allVerified = verify;
      const levels: Level[] = compare ? ["fast", "balanced", "max"] : [level];
      await Promise.all(
        plan.tasks
          .slice()
          .sort((a, b) => b.data.length - a.data.length)
          .map(async (t) => {
            const sizes: Partial<Record<Level, number>> = {};
            for (const l of levels) {
              const res = await pool.run(
                { type: "compress", data: t.data, name: t.members.length === 1 ? baseName(t.label) : undefined, level: l, verify },
                (fraction, message) => patch(t.id, { fraction, message }),
              );
              if (res.type !== "compressed") return;
              sizes[l] = res.archive.length;
              patch(t.id, { compare: { ...sizes } });
              if (l !== level) continue;
              archives[t.id] = res.archive;
              if (res.report.verified === false) allVerified = false;
              patch(t.id, { compressedSize: res.archive.length, engine: res.report.chosen });
            }
            patch(t.id, { fraction: 1, message: verify ? "Verified" : "Done" });
          }),
      );
      const data = single ? archives[0] : assembleBundle(inputs, plan, archives);
      // the size the user handed over (a .zip counts as the .zip, not as its contents)
      const originalSize = originals.reduce((s, f) => s + f.data.length, 0);
      const result: Packed = {
        name: archiveNameFor(inputs.map((f) => f.name)),
        data,
        files: inputs.length,
        originalSize,
        duplicates: plan.duplicates,
        zips: expanded.opened,
        ms: performance.now() - start,
        verified: allVerified,
      };
      setPacked(result);
      record({ name: result.name, fileCount: result.files, originalSize, compressedSize: data.length, level, durationMs: result.ms });
    },
    [level, solid, verify, compare, openZips, record],
  );

  const restoreArchives = useCallback(async (archives: BatchInput[]) => {
    const pool = newPool();
    const decode = async (data: Uint8Array) => {
      const r = await pool.run({ type: "decompress", data });
      if (r.type !== "decompressed") throw new Error("Unexpected worker reply");
      return r;
    };
    for (const a of archives) {
      setBusy(`Restoring ${a.name}`);
      let entries: BatchInput[];
      if (isBundle(a.data)) {
        const bundle = readBundle(a.data);
        const groups = await Promise.all(bundle.archives.map(async (g) => (await decode(g)).data));
        entries = bundle.entries.map((e) => ({ name: e.name, data: sliceEntry(e, groups[e.group] ?? null) }));
      } else {
        const r = await decode(a.data);
        entries = [{ name: r.info.name || stemOf(a.name), data: r.data }];
      }
      const u: Unpacked = { ...layoutRestored(entries, a.name), source: a.name };
      setRestored((prev) => [...prev, u]);
      deliver(u);
    }
  }, []);

  const handle = useCallback(
    async (list: Picked[]) => {
      if (!list.length) return;
      setBusy("Reading files");
      setError(null);
      setRows([]);
      setPacked(null);
      setRestored([]);
      try {
        const total = list.reduce((s, f) => s + f.file.size, 0);
        if (total > 1 << 30) throw new Error("NOVA handles up to 1 GB at a time.");
        const inputs: BatchInput[] = [];
        for (const { file, path } of list) inputs.push({ name: path, data: new Uint8Array(await file.arrayBuffer()) });
        const archives = inputs.every((f) => /\.(nova|novb)$/i.test(f.name));
        if (archives) {
          setTab("restore");
          await restoreArchives(inputs);
        } else if (tab === "restore") {
          throw new Error("Choose .nova or .novb archives to restore.");
        } else {
          setBusy("Compressing");
          await compressFiles(inputs);
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (message !== "Cancelled" && message !== "Pool terminated") setError(message);
      } finally {
        setBusy(null);
      }
    },
    [tab, compressFiles, restoreArchives],
  );

  const onPick = (e: ChangeEvent<HTMLInputElement>) => {
    const list = Array.from(e.target.files ?? [], (file) => ({ file, path: file.webkitRelativePath || file.name }));
    e.target.value = "";
    void handle(list);
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDrag(false);
    if (busy) return;
    filesFromDrop(e.dataTransfer)
      .then(handle)
      .catch(() => setError("Could not read the dropped items."));
  };

  const switchTab = (t: Tab) => {
    setTab(t);
    setError(null);
    setRows([]);
    setPacked(null);
    setRestored([]);
  };

  return (
    <div className="space-y-5">
      <div className="inline-flex gap-1 rounded-xl border border-white/10 bg-white/[0.03] p-1">
        {(["compress", "restore"] as Tab[]).map((t) => (
          <button
            key={t}
            disabled={!!busy}
            onClick={() => switchTab(t)}
            className={`rounded-lg px-4 py-2 text-sm font-medium transition ${tab === t ? "bg-cyan-400/15 text-cyan-200" : "text-slate-400 hover:text-slate-200"}`}
          >
            {t === "compress" ? "Compress (Batch)" : "Restore"}
          </button>
        ))}
      </div>

      {tab === "compress" && (
        <>
          <fieldset disabled={!!busy} className="grid gap-4 sm:grid-cols-3">
            {LEVELS.map((l) => (
              <button
                key={l.id}
                onClick={() => setLevel(l.id)}
                aria-pressed={level === l.id}
                className={`rounded-xl border p-4 text-left transition disabled:opacity-60 ${level === l.id ? "border-cyan-500/70 bg-cyan-400/10" : "border-white/10 bg-white/[0.02] hover:border-white/25"}`}
              >
                <span className="block text-sm font-semibold text-white">{l.title}</span>
                <span className="mt-2 block text-xs text-slate-400">{l.blurb}</span>
              </button>
            ))}
          </fieldset>
          <fieldset disabled={!!busy} className="flex flex-wrap items-center gap-x-6 gap-y-2">
            <Check checked={solid} onChange={setSolid}>Solid batch (group similar text/binary files)</Check>
            <Check checked={openZips} onChange={setOpenZips}>Extract .zip files first (smaller)</Check>
            <Check checked={verify} onChange={setVerify}>Verify every file byte-for-byte</Check>
            <Check checked={compare} onChange={setCompare}>Compare all three levels</Check>
            <span className="text-sm text-slate-500">{WORKERS} parallel worker{WORKERS > 1 ? "s" : ""}</span>
          </fieldset>
          {openZips && (
            <p className="text-xs text-slate-500">
              Extracted .zip files restore as their contents, not as the original .zip. Untick to keep the exact .zip bytes.
            </p>
          )}
        </>
      )}

      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={onDrop}
        className={`flex min-h-44 flex-col items-center justify-center rounded-2xl border-2 border-dashed p-8 text-center transition ${drag ? "border-cyan-400 bg-cyan-400/5" : "border-slate-700/80 bg-white/[0.015]"}`}
      >
        {busy ? (
          <>
            <div className="size-6 animate-spin rounded-full border-2 border-cyan-300 border-t-transparent" />
            <p className="mt-3 text-slate-200">{busy}…</p>
            <button onClick={() => poolRef.current?.terminate()} className={`mt-3 ${ghostBtn}`}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <p className="text-slate-100">{tab === "compress" ? "Drop one or many files here" : "Drop .nova archives here"}</p>
            <p className="mt-1.5 text-xs text-slate-500">Everything runs locally on your device - nothing is uploaded.</p>
            <div className="mt-4 flex gap-3">
              <button className={primaryBtn} onClick={() => filesInput.current?.click()}>
                {tab === "compress" ? "Choose files" : "Choose archives"}
              </button>
              {tab === "compress" && (
                <button className={ghostBtn} onClick={() => folderInput.current?.click()}>
                  Choose a folder
                </button>
              )}
            </div>
          </>
        )}
        <input ref={filesInput} type="file" multiple hidden onChange={onPick} accept={tab === "restore" ? ".nova,.novb" : undefined} />
        <input ref={folderInput} type="file" multiple hidden onChange={onPick} {...{ webkitdirectory: "" }} />
      </div>

      {error && <p className="rounded-lg border border-rose-400/30 bg-rose-400/10 p-3 text-sm text-rose-200">{error}</p>}

      {packed && (
        <section className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-cyan-400/30 bg-cyan-400/[0.06] p-5">
          <div>
            <p className="break-all font-semibold text-white">{packed.name}</p>
            <p className="mt-1 text-sm text-slate-400">
              {packed.files} file(s) · {fmtBytes(packed.originalSize)} → {fmtBytes(packed.data.length)} ·{" "}
              <span className="text-cyan-300">{saved(packed.originalSize, packed.data.length)} saved</span> · {fmtMs(packed.ms)}
              {packed.duplicates > 0 && ` · ${packed.duplicates} duplicate(s) stored once`}
              {packed.zips > 0 && ` · ${packed.zips} zip(s) extracted`}
            </p>
            <p className={`mt-1 text-xs ${packed.verified ? "text-emerald-300" : "text-amber-300"}`}>
              {packed.verified ? "Lossless reconstruction verified byte-for-byte" : "Not verified"}
            </p>
          </div>
          <button className={primaryBtn} onClick={() => download(packed.name, packed.data)}>
            Download .nova
          </button>
        </section>
      )}

      {rows.length > 0 && (
        <ul className="max-h-96 divide-y divide-white/5 overflow-auto rounded-2xl border border-white/10 bg-white/[0.02] px-5 text-sm">
          {rows.map((r) => (
            <li key={r.id} className="py-3">
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                <span className="min-w-0 flex-1 truncate text-slate-200">{r.label}</span>
                <span className="tabular-nums text-slate-400">
                  {fmtBytes(r.originalSize)}
                  {r.compressedSize !== undefined && ` → ${fmtBytes(r.compressedSize)}`}
                </span>
                <span className="w-16 text-right tabular-nums text-cyan-300">
                  {r.compressedSize !== undefined ? saved(r.originalSize, r.compressedSize) : ""}
                </span>
              </div>
              <p className="mt-1 text-xs text-slate-500">{r.engine && r.fraction >= 1 ? `${r.engine} · ${r.message}` : r.message}</p>
              {compare && (
                <p className="mt-1 text-xs tabular-nums text-slate-400">
                  {LEVELS.map((l) => `${l.title} ${r.compare[l.id] !== undefined ? fmtBytes(r.compare[l.id]!) : "…"}`).join("  ·  ")}
                </p>
              )}
              {r.fraction < 1 && busy && (
                <div className="mt-2 h-1 overflow-hidden rounded bg-white/5">
                  <div className="h-full bg-cyan-400 transition-all" style={{ width: `${Math.round(r.fraction * 100)}%` }} />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {restored.map((u, i) => (
        <section key={i} className="rounded-2xl border border-white/10 bg-white/[0.02] p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-slate-300">
              <span className="font-semibold text-white">{u.source}</span> · {u.files.length} file(s) restored and checksum verified
            </p>
            <div className="flex gap-3">
              <button className={primaryBtn} onClick={() => deliver(u)}>
                {u.folder ? "Download as ZIP" : "Download file"}
              </button>
              {u.folder && canPickFolder && (
                <button className={ghostBtn} onClick={() => void saveAsFolder(u).catch((e: Error) => e.name !== "AbortError" && setError(e.message))}>
                  Save as folder
                </button>
              )}
            </div>
          </div>
          <ul className="mt-3 max-h-48 overflow-auto text-xs text-slate-500">
            {u.files.map((f) => (
              <li key={f.name} className="flex justify-between gap-4 py-0.5">
                <span className="truncate">{f.name}</span>
                <span className="tabular-nums">{fmtBytes(f.data.length)}</span>
              </li>
            ))}
          </ul>
        </section>
      ))}

      <HistoryPanel data={history.data} error={history.error} onClear={history.clear} />
    </div>
  );
}


import { useCallback, useEffect, useState } from "react";
import { fmtBytes, fmtMs, saved } from "./format";

interface JobEntry {
  id: number;
  name: string;
  fileCount: number;
  originalSize: number;
  compressedSize: number;
  level: string;
  durationMs: number;
}

interface Data {
  recent: JobEntry[];
  totals: { count: number; original: number; compressed: number };
}

export interface NewJob {
  name: string;
  fileCount: number;
  originalSize: number;
  compressedSize: number;
  level: string;
  durationMs: number;
}

interface StoredHistory {
  nextId: number;
  jobs: JobEntry[];
  totals: { count: number; original: number; compressed: number };
}

const STORAGE_KEY = "nova-history";
const MAX_RECENT = 12;
const MAX_STORED = 100;

const emptyStore = (): StoredHistory => ({
  nextId: 1,
  jobs: [],
  totals: { count: 0, original: 0, compressed: 0 },
});

const toView = (store: StoredHistory): Data => ({
  recent: store.jobs.slice(0, MAX_RECENT),
  totals: store.totals,
});

function sanitizeInt(v: unknown, max: number): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v) : null;
}

function isValidLevel(v: unknown): v is "fast" | "balanced" | "max" {
  return v === "fast" || v === "balanced" || v === "max";
}

function readStore(): StoredHistory {
  if (typeof window === "undefined") return emptyStore();
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) return emptyStore();
  try {
    const parsed = JSON.parse(raw) as Partial<StoredHistory>;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.jobs) || !parsed.totals) {
      return emptyStore();
    }
    return {
      nextId: sanitizeInt(parsed.nextId, 1e9) ?? 1,
      jobs: parsed.jobs.filter(
        (j): j is JobEntry =>
          !!j &&
          typeof j === "object" &&
          typeof j.id === "number" &&
          typeof j.name === "string" &&
          typeof j.fileCount === "number" &&
          typeof j.originalSize === "number" &&
          typeof j.compressedSize === "number" &&
          typeof j.level === "string" &&
          typeof j.durationMs === "number",
      ),
      totals: {
        count: sanitizeInt(parsed.totals.count, 1e9) ?? 0,
        original: sanitizeInt(parsed.totals.original, 1e15) ?? 0,
        compressed: sanitizeInt(parsed.totals.compressed, 1e15) ?? 0,
      },
    };
  } catch {
    return emptyStore();
  }
}

function writeStore(store: StoredHistory) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
}

export function useHistory() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState(false);

  const load = useCallback(() => {
    try {
      setData(toView(readStore()));
      setError(false);
    } catch {
      setError(true);
    }
  }, []);

  const record = useCallback((job: NewJob) => {
    try {
      const fileCount = sanitizeInt(job.fileCount, 1e7);
      const originalSize = sanitizeInt(job.originalSize, 1e13);
      const compressedSize = sanitizeInt(job.compressedSize, 1e13);
      const durationMs = sanitizeInt(job.durationMs, 2e9);
      const name = typeof job.name === "string" ? job.name.slice(0, 200) : "";

      if (!name || fileCount === null || originalSize === null || compressedSize === null || durationMs === null || !isValidLevel(job.level)) {
        setError(true);
        return;
      }

      const store = readStore();
      const entry: JobEntry = {
        id: store.nextId,
        name,
        fileCount,
        originalSize,
        compressedSize,
        level: job.level,
        durationMs,
      };
      const updated: StoredHistory = {
        nextId: store.nextId + 1,
        jobs: [entry, ...store.jobs].slice(0, MAX_STORED),
        totals: {
          count: store.totals.count + 1,
          original: store.totals.original + originalSize,
          compressed: store.totals.compressed + compressedSize,
        },
      };
      writeStore(updated);
      setData(toView(updated));
      setError(false);
    } catch {
      setError(true);
    }
  }, []);

  const clear = useCallback(() => {
    try {
      const empty = emptyStore();
      localStorage.removeItem(STORAGE_KEY);
      setData(toView(empty));
      setError(false);
    } catch {
      setError(true);
    }
  }, []);

  useEffect(() => {
    // initial load from localStorage on client mount
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
  }, [load]);

  return { data, error, record, clear };
}

export function HistoryPanel({ data, error, onClear }: { data: Data | null; error: boolean; onClear: () => void }) {
  return (
    <section className="rounded-2xl border border-white/10 bg-white/[0.02] p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-semibold text-white">Your history</h2>
        {data && data.totals.count > 0 && (
          <div className="flex items-center gap-4 text-sm text-slate-400">
            <span>
              {data.totals.count} job(s), {fmtBytes(Math.max(0, data.totals.original - data.totals.compressed))} saved
            </span>
            <button onClick={onClear} className="text-slate-500 underline hover:text-rose-300">
              Clear
            </button>
          </div>
        )}
      </div>
      {error && <p className="mt-3 text-sm text-amber-300">History is unavailable right now. Compression still works.</p>}
      {!error && !data && <p className="mt-3 text-sm text-slate-500">Loading…</p>}
      {data && data.recent.length === 0 && <p className="mt-3 text-sm text-slate-500">Nothing yet. Only names and sizes are saved locally on this device, never file contents.</p>}
      {data && data.recent.length > 0 && (
        <ul className="mt-3 divide-y divide-white/5 text-sm">
          {data.recent.map((j) => (
            <li key={j.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2">
              <span className="min-w-0 flex-1 truncate text-slate-200">{j.name}</span>
              <span className="text-slate-500">
                {j.fileCount} file(s) · {j.level} · {fmtMs(j.durationMs)}
              </span>
              <span className="tabular-nums text-slate-400">
                {fmtBytes(j.originalSize)} → {fmtBytes(j.compressedSize)}
              </span>
              <span className="w-16 text-right tabular-nums text-cyan-300">{saved(j.originalSize, j.compressedSize)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
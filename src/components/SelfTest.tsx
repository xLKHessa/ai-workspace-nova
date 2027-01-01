import { useEffect, useRef, useState } from "react";
import type { SelfTestResult } from "../lib/nova/selftest";
import TestWorker from "./selftest.worker?worker&inline";

export default function SelfTest() {
  const [results, setResults] = useState<SelfTestResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const worker = useRef<Worker | null>(null);
  useEffect(() => () => worker.current?.terminate(), []);

  function run() {
    setBusy(true);
    setError(null);
    worker.current?.terminate();
    const w: Worker = new TestWorker();
    worker.current = w;
    w.onmessage = (e: MessageEvent<SelfTestResult[]>) => {
      setResults(e.data);
      setBusy(false);
    };
    w.onerror = (e) => {
      setError(e.message || "The test worker crashed");
      setBusy(false);
    };
    w.postMessage("run");
  }

  const failed = results?.filter((r) => !r.ok) ?? [];
  return (
    <div className="mt-6 space-y-4">
      <button onClick={run} disabled={busy} className="rounded-lg bg-cyan-400 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-cyan-300 disabled:opacity-50">
        {busy ? "Running…" : "Run all round-trip tests"}
      </button>
      {error && <p className="text-sm text-rose-300">{error}</p>}
      {results && (
        <>
          <p className={`rounded-lg border p-3 text-sm ${failed.length ? "border-rose-400/40 text-rose-200" : "border-emerald-400/40 text-emerald-200"}`}>
            {results.length - failed.length}/{results.length} passed
          </p>
          <ul className="max-h-96 overflow-auto rounded-lg border border-white/10 p-3 text-xs text-slate-400">
            {results.map((r, i) => (
              <li key={i} className={r.ok ? "" : "text-rose-300"}>
                {r.ok ? "PASS" : "FAIL"} - {r.name}
                {r.detail && `: ${r.detail}`}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

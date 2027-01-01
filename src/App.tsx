import { useState } from "react";
import Lab from "./components/Lab";
import SelfTest from "./components/SelfTest";

const NEWS: [string, string][] = [
  ["NOVA-CM5 context mixing", "New text and binary core: checksummed context tables, run history, a four-way neural mixer and three correction stages. On our code and JSON samples the output was about 15-35% smaller than brotli."],
  ["Built-in text primers", "The model reads common English, code and markup before your file, so small files no longer start from zero."],
  ["Open .zip files", "ZIP members are extracted and compressed together. Untick the option to keep the exact .zip bytes; those now share one model too."],
  ["Lossless GIF recompression", "LZW pixels are decoded, modelled and re-encoded bit for bit. GIFs that cannot be rebuilt exactly are left untouched."],
  ["Hard-to-compress files", "Segmenting recompresses JPEGs hidden inside MP3s or PDFs, reshapes MP4 sample tables, splits MP3 headers and sets random data aside."],
  ["Media models", "NOVA-PIX, NOVA-WAVE and NOVA-JPEG remain. Flat screenshots and diagrams also try the context model, and palette PNGs are unfiltered first."],
];

export default function App() {
  const [view, setView] = useState<"lab" | "test">("lab");
  const nav = (id: typeof view, label: string) => (
    <button onClick={() => setView(id)} className={`text-sm transition hover:text-white ${view === id ? "text-white" : "text-slate-400"}`}>
      {label}
    </button>
  );

  return (
    <div className="min-h-screen">
      <header className="border-b border-white/10">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-5 py-4">
          <button onClick={() => setView("lab")} className="flex items-center gap-2">
            <span className="grid size-7 place-items-center rounded-md bg-gradient-to-br from-cyan-300 to-violet-400 text-sm font-bold text-slate-950">N</span>
            <span className="text-lg font-bold tracking-tight text-white">NOVA</span>
            <span className="rounded bg-cyan-400/15 px-1.5 py-0.5 text-[11px] font-semibold text-cyan-300">v0.5</span>
          </button>
          <nav className="flex gap-5">
            {nav("lab", "Lab")}
            {nav("test", "Self-test")}
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-5 py-10">
        {/* the lab stays mounted so a running job survives a visit to the tests */}
        <div hidden={view !== "lab"}>
          <h1 className="text-4xl font-bold tracking-tight text-white sm:text-5xl">
            Compress anything.{" "}
            <span className="bg-gradient-to-r from-cyan-300 to-violet-400 bg-clip-text text-transparent">Prove it is lossless.</span>
          </h1>
          <p className="mb-12 mt-4 max-w-3xl leading-relaxed text-slate-400">
            NOVA is a from-scratch compression research engine (no zlib, no zstd, no brotli). v0.5 adds a stronger context-mixing core, text primers, GIF
            recompression, ZIP extraction and segment-aware handling of files that are already compressed.
          </p>
          <Lab />
          <section className="mt-12">
            <h2 className="text-lg font-semibold text-white">What is new in v0.5</h2>
            <div className="mt-4 grid gap-4 md:grid-cols-3">
              {NEWS.map(([title, text]) => (
                <article key={title} className="rounded-xl border border-white/10 bg-white/[0.02] p-4">
                  <h3 className="text-sm font-semibold text-cyan-200">{title}</h3>
                  <p className="mt-2 text-sm leading-relaxed text-slate-400">{text}</p>
                </article>
              ))}
            </div>
            <p className="mt-4 text-sm text-slate-500">
              Video, music and encrypted data are already close to their limit: expect small gains there. NOVA never discards quality. Maximum level is smaller than 0.4 but about 3x slower on
              large text: roughly 30 KB/s per worker with verification on, on our test machine. Use Balanced when speed matters.
            </p>
          </section>
        </div>
        {view === "test" && (
          <section>
            <h1 className="text-3xl font-bold text-white">Self-test</h1>
            <p className="mt-2 text-slate-400">Byte-for-byte reconstruction of every engine, old archive compatibility and corruption detection, run on your device.</p>
            <SelfTest />
          </section>
        )}
      </main>
    </div>
  );
}

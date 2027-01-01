/**
 * NOVA stage 1 (Intelligent File Analyzer) and stage 2 (Pattern Miner).
 * Pure heuristics over a bounded sample of the file - never modifies data.
 */

import { detectMedia, detectPackedMedia, type MediaInfo } from "./media";

export type FileFamily =
  | "empty"
  | "media"
  | "compressed"
  | "executable"
  | "database"
  | "source-code"
  | "log"
  | "csv"
  | "structured-text"
  | "text"
  | "binary"
  | "high-entropy";

export interface PatternHit {
  preview: string;
  length: number;
  count: number;
  savings: number;
}

export interface Analysis {
  size: number;
  sampled: number;
  family: FileFamily;
  detail: string;
  entropy0: number;
  entropy1: number;
  runFraction: number;
  printableFraction: number;
  repeatFraction: number;
  compressibility: "none" | "low" | "medium" | "high";
  /** best-effort prediction of the reduction achievable (0..1) from cheap statistics */
  estimatedReduction: number;
  x86Calls: number;
  /** detected fixed record width for structured binary data (0 = none) */
  stride: number;
  patterns: PatternHit[];
  /** geometry of raw image / audio / video data (v0.3) */
  media: MediaInfo | null;
  /** name of an already entropy-coded media container (JPEG, PNG, MP4 ...) */
  packed: string | null;
}

const SAMPLE = 1 << 20;

function startsWith(d: Uint8Array, sig: number[], off = 0): boolean {
  if (d.length < off + sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (d[off + i] !== sig[i]) return false;
  return true;
}

function ascii(s: string): number[] {
  return Array.from(s).map((c) => c.charCodeAt(0));
}

function detectMagic(d: Uint8Array): { family: FileFamily; detail: string } | null {
  const m: [number[], FileFamily, string, number?][] = [
    [[0x7f, 0x45, 0x4c, 0x46], "executable", "ELF executable / shared object"],
    [[0x4d, 0x5a], "executable", "Windows PE executable"],
    [[0xcf, 0xfa, 0xed, 0xfe], "executable", "Mach-O executable"],
    [[0xca, 0xfe, 0xba, 0xbe], "executable", "Java class / Mach-O universal"],
    [[0x00, 0x61, 0x73, 0x6d], "executable", "WebAssembly module"],
    [ascii("SQLite format 3\0"), "database", "SQLite database"],
    [[0x1f, 0x8b], "compressed", "gzip stream"],
    [[0x50, 0x4b, 0x03, 0x04], "compressed", "ZIP / JAR / package container"],
    [[0x89, 0x50, 0x4e, 0x47], "compressed", "PNG image"],
    [[0xff, 0xd8, 0xff], "compressed", "JPEG image"],
    [ascii("BZh"), "compressed", "bzip2 stream"],
    [[0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], "compressed", "xz stream"],
    [[0x28, 0xb5, 0x2f, 0xfd], "compressed", "zstd stream"],
    [ascii("Rar!"), "compressed", "RAR archive"],
    [[0x37, 0x7a, 0xbc, 0xaf], "compressed", "7-Zip archive"],
    [ascii("ID3"), "compressed", "MP3 audio"],
    [ascii("NOVA"), "compressed", "NOVA archive"],
  ];
  for (const [sig, family, detail] of m) if (startsWith(d, sig)) return { family, detail };
  if (startsWith(d, ascii("ftyp"), 4)) return { family: "compressed", detail: "MP4 / ISO media" };
  if (startsWith(d, ascii("ustar"), 257)) return { family: "binary", detail: "tar archive (uncompressed container)" };
  return null;
}

function classifyText(text: string): { family: FileFamily; detail: string } {
  const head = text.slice(0, 60000);
  const lines = head.split("\n").slice(0, 400);
  const nonEmpty = lines.filter((l) => l.trim().length > 0);

  if (/^\s*(<\?xml|<!DOCTYPE|<html)/i.test(head)) return { family: "structured-text", detail: "XML / HTML markup" };
  if (/^\s*[[{]/.test(head) && /"\s*:\s*/.test(head)) return { family: "structured-text", detail: "JSON document" };
  if (/(^|\n)\s*(INSERT INTO|CREATE TABLE|COPY .* FROM stdin)/i.test(head))
    return { family: "database", detail: "SQL dump / database export" };

  const tsRe = /^(\[?\d{4}[-/]\d{2}[-/]\d{2}|\[?[A-Z][a-z]{2}\s+\d+\s\d\d:|\d{1,3}(\.\d{1,3}){3}\s|\d{2}:\d{2}:\d{2})/;
  const tsLines = nonEmpty.filter((l) => tsRe.test(l)).length;
  if (nonEmpty.length >= 5 && tsLines / nonEmpty.length > 0.5) return { family: "log", detail: "Timestamped log file" };

  for (const sep of [",", "\t", ";", "|"]) {
    const counts = nonEmpty.slice(0, 50).map((l) => l.split(sep).length - 1);
    if (counts.length >= 4 && counts[0] >= 2) {
      const same = counts.filter((c) => c === counts[0]).length / counts.length;
      if (same > 0.8) return { family: "csv", detail: sep === "\t" ? "TSV table / database export" : "CSV table / database export" };
    }
  }

  const langs: [string, RegExp][] = [
    ["Python", /(^|\n)\s*(def |class \w+.*:|import \w+|from \w+ import)/],
    ["C / C++", /(#include\s*[<"]|\bstd::|\btemplate\s*<|\bnamespace\b|\bint main\s*\()/],
    ["Java / C#", /(\bpublic\s+(static\s+)?(class|interface|void)\b|\bimport\s+java\.|\bpackage\s+[\w.]+;)/],
    ["JavaScript / TypeScript", /(\bfunction\s*\w*\(|\bconst\s+\w+\s*=|=>\s*[{(]|\bmodule\.exports|\bexport\s+(default|const|function)|\brequire\()/],
    ["Go / Rust", /(\bfunc\s+\w+\(|\bfn\s+\w+\(|\blet\s+mut\b|\bpackage\s+\w+\n)/],
  ];
  let best: { name: string; hits: number } | null = null;
  for (const [name, re] of langs) {
    const hits = (head.match(new RegExp(re.source, "g")) || []).length;
    if (hits >= 3 && (!best || hits > best.hits)) best = { name, hits };
  }
  if (best) return { family: "source-code", detail: `${best.name} source code` };
  if (/[{};]\s*\n/.test(head) && /\b(if|for|while|return)\b/.test(head)) return { family: "source-code", detail: "Source code" };
  return { family: "text", detail: "Natural-language / plain text" };
}

export function countX86Calls(d: Uint8Array, limit = SAMPLE): number {
  let c = 0;
  const n = Math.min(d.length, limit) - 4;
  for (let i = 0; i < n; i++) {
    if ((d[i] === 0xe8 || d[i] === 0xe9) && (d[i + 4] === 0 || d[i + 4] === 0xff)) c++;
  }
  return c;
}

export function analyze(data: Uint8Array): Analysis {
  const size = data.length;
  const n = Math.min(size, SAMPLE);
  const sample = data.subarray(0, n);

  if (size === 0) {
    return {
      size, sampled: 0, family: "empty", detail: "Empty file", entropy0: 0, entropy1: 0, runFraction: 0,
      printableFraction: 0, repeatFraction: 0, compressibility: "none", estimatedReduction: 0, x86Calls: 0, stride: 0, patterns: [], media: null, packed: null,
    };
  }

  // order-0 / order-1 entropy and run fraction
  const hist = new Uint32Array(256);
  const hist1 = new Uint32Array(65536);
  let runBytes = 0;
  let printable = 0;
  let prev = 0;
  let runLen = 1;
  for (let i = 0; i < n; i++) {
    const b = sample[i];
    hist[b]++;
    hist1[(prev << 8) | b]++;
    if (b >= 32 && b < 127) printable++;
    else if (b === 10 || b === 13 || b === 9) printable++;
    if (i > 0 && b === prev) {
      runLen++;
    } else {
      if (runLen >= 8) runBytes += runLen;
      runLen = 1;
    }
    prev = b;
  }
  if (runLen >= 8) runBytes += runLen;

  let e0 = 0;
  for (let b = 0; b < 256; b++) if (hist[b]) e0 -= (hist[b] / n) * Math.log2(hist[b] / n);
  let e1 = 0;
  for (let a = 0; a < 256; a++) {
    let tot = 0;
    for (let b = 0; b < 256; b++) tot += hist1[(a << 8) | b];
    if (!tot) continue;
    for (let b = 0; b < 256; b++) {
      const c = hist1[(a << 8) | b];
      if (c) e1 -= (c / n) * Math.log2(c / tot);
    }
  }

  // repeated 8-byte windows (long-range redundancy indicator)
  // open-addressing table of full 32-bit window hashes: no false "repeats" on random data
  const TB = 21;
  const table = new Int32Array(1 << TB);
  let repeats = 0;
  const rn = Math.min(n, 1 << 19);
  for (let i = 0; i + 8 <= rn; i++) {
    let h = Math.imul(sample[i] | (sample[i + 1] << 8) | (sample[i + 2] << 16) | (sample[i + 3] << 24), 0x9e3779b1);
    h = Math.imul(h ^ (sample[i + 4] | (sample[i + 5] << 8) | (sample[i + 6] << 16) | (sample[i + 7] << 24)), 0x85ebca6b);
    h ^= h >>> 15;
    if (h === 0) h = 1;
    let slot = (Math.imul(h, 0x2545f491) >>> (32 - TB)) | 0;
    for (;;) {
      const v = table[slot];
      if (v === 0) {
        table[slot] = h;
        break;
      }
      if (v === h) {
        repeats++;
        break;
      }
      slot = (slot + 1) & ((1 << TB) - 1);
    }
  }
  const repeatFraction = rn > 8 ? repeats / (rn - 7) : 0;
  const printableFraction = printable / n;
  const x86Calls = countX86Calls(sample);

  // family
  let family: FileFamily;
  let detail: string;
  const media = detectMedia(data);
  const packed = media ? null : detectPackedMedia(data);
  const magic = media ? null : detectMagic(data);
  if (media) {
    family = "media";
    detail = media.detail;
  } else if (magic) {
    family = magic.family;
    detail = magic.detail;
  } else if (printableFraction > 0.93) {
    let text = "";
    try {
      text = new TextDecoder("utf-8", { fatal: false }).decode(sample.subarray(0, 65536));
    } catch {
      text = "";
    }
    const c = classifyText(text);
    family = c.family;
    detail = c.detail;
  } else if (e0 > 7.9 && repeatFraction < 0.02) {
    family = "high-entropy";
    detail = "Random / encrypted / compressed-looking data";
  } else {
    family = "binary";
    detail = x86Calls > n / 400 ? "Machine-code-like binary" : "Structured or mixed binary data";
    if (x86Calls > n / 300) family = "executable";
  }
  if (family === "compressed" && e0 < 7.5 && repeatFraction > 0.1) {
    detail += " (low entropy - may still be compressible)";
    family = "binary";
  }

  // compressibility estimate from cheap statistics
  let compressibility: Analysis["compressibility"];
  const bound = Math.min(e1, e0) / 8;
  const estimatedReduction = Math.max(0, Math.min(0.99, 1 - bound * (1 - Math.min(0.9, repeatFraction * 0.9)) - 0.02));
  if (family === "media") compressibility = estimatedReduction > 0.35 ? "high" : "medium";
  else if (family === "high-entropy" || (e0 > 7.97 && repeatFraction < 0.01)) compressibility = "none";
  else if (family === "compressed" && repeatFraction < 0.05) compressibility = "none";
  else if (estimatedReduction > 0.7) compressibility = "high";
  else if (estimatedReduction > 0.35) compressibility = "medium";
  else compressibility = "low";

  return {
    size, sampled: n, family, detail, entropy0: e0, entropy1: e1, runFraction: runBytes / n,
    printableFraction, repeatFraction, compressibility, estimatedReduction, x86Calls,
    stride: media ? media.stride : family === "binary" || family === "database" ? detectStride(sample) : 0,
    patterns: minePatterns(sample.subarray(0, Math.min(n, 1 << 18))),
    media,
    packed,
  };
}

/** Pattern Miner: content-anchored sampling of 12-byte windows, extended to maximal repeats. */
export function minePatterns(d: Uint8Array, top = 8): PatternHit[] {
  const W = 12;
  const map = new Map<number, { first: number; last: number; count: number }>();
  for (let i = 0; i + W <= d.length; i++) {
    let h = 0;
    for (let k = 0; k < W; k++) h = Math.imul(h + d[i + k] + 1, 0x2545f491);
    h ^= h >>> 15;
    if ((h & 7) !== 0) continue;
    const e = map.get(h);
    if (e) {
      if (i - e.last >= W) {
        e.last = i;
        e.count++;
      }
    } else map.set(h, { first: i, last: i, count: 1 });
  }
  const hits: PatternHit[] = [];
  for (const e of map.values()) {
    if (e.count < 3) continue;
    let L = W;
    while (L < 64 && e.last + L < d.length && d[e.first + L] === d[e.last + L]) L++;
    hits.push({ preview: "", length: L, count: e.count, savings: (e.count - 1) * L });
    const h = hits[hits.length - 1];
    h.preview = Array.from(d.subarray(e.first, e.first + Math.min(L, 40)))
      .map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : b === 10 ? "⏎" : b === 9 ? "⇥" : "·"))
      .join("");
  }
  hits.sort((a, b) => b.savings - a.savings);
  const out: PatternHit[] = [];
  for (const h of hits) {
    if (out.some((o) => o.preview.includes(h.preview.slice(0, 10)) || h.preview.includes(o.preview.slice(0, 10)))) continue;
    out.push(h);
    if (out.length >= top) break;
  }
  return out;
}

/** Detects a fixed record width via byte-equality autocorrelation (ignores equal-neighbour runs). */
export function detectStride(d: Uint8Array): number {
  const n = Math.min(d.length, 1 << 16);
  if (n < 2048) return 0;
  const scores = new Float64Array(257);
  for (let S = 2; S <= 256; S++) {
    let eq = 0;
    for (let i = S + 1; i < n; i++) if (d[i] === d[i - S] && d[i] !== d[i - 1]) eq++;
    scores[S] = eq / (n - S);
  }
  let best = 0;
  for (let S = 2; S <= 256; S++) if (scores[S] > scores[best]) best = S;
  if (!best || scores[best] < 0.03) return 0;
  for (let S = 2; S < best; S++) if (best % S === 0 && scores[S] >= 0.8 * scores[best]) return S;
  return best;
}

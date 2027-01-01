/**
 * Strict byte-for-byte reconstruction tests. Used by the CLI and by /api/selftest.
 */
import { compress, compressWith, decompress, inspectArchive, METHOD_CM, METHOD_JPEG, METHOD_LZ, METHOD_LZR, METHOD_STORED, METHOD_JPEGX, METHOD_PIX, METHOD_WAVE, METHOD_PRECOMP, type Level, type Spec } from "./archive";
import { assembleBundle, compressBatch, extractBundle, inspectBundle, planBatch } from "./batch";
import { packFiles, unpack } from "./nova";
import { CONTAINERS, JPEGS, LEGACY_CM, LEGACY_LZ, LEGACY_TEXT, fromB64 } from "./fixtures";
import { LZ_FAST, LZ_MAX, LZ_NORMAL } from "./lz";
import { LZR_FAST, LZR_MAX, LZR_NORMAL } from "./lzr";
import { TRANSFORM_DELTA2, TRANSFORM_X86 } from "./transform";
import { METHOD_CM5, METHOD_GIF, METHOD_SEG } from "./archive";
import { expandZips } from "./nova";
import { makeZip } from "./zip";
import { ByteReader, ByteWriter, bytesEqual, crc32 } from "./util";

export function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomBytes(n: number, seed: number) {
  const r = prng(seed);
  const d = new Uint8Array(n);
  for (let i = 0; i < n; i++) d[i] = (r() * 256) | 0;
  return d;
}

function textBytes(s: string) {
  return new TextEncoder().encode(s);
}

export interface SelfTestResult {
  name: string;
  ok: boolean;
  detail?: string;
}

const SPECS: [string, Spec][] = [
  ["stored", { method: METHOD_STORED }],
  ["lz-fast", { method: METHOD_LZ, lz: LZ_FAST }],
  ["lz-normal", { method: METHOD_LZ, lz: LZ_NORMAL }],
  ["lz-max", { method: METHOD_LZ, lz: LZ_MAX }],
  ["cm-balanced", { method: METHOD_CM, profile: 1 }],
  ["cm-max", { method: METHOD_CM, profile: 2 }],
  ["cm-records", { method: METHOD_CM, profile: 3, stride: 8 }],
  ["cm-max+x86", { method: METHOD_CM, profile: 2, transform: TRANSFORM_X86 }],
  ["lzr-fast", { method: METHOD_LZR, lzr: LZR_FAST }],
  ["lzr-normal", { method: METHOD_LZR, lzr: LZR_NORMAL }],
  ["lzr-max", { method: METHOD_LZR, lzr: LZR_MAX }],
  ["cm-media", { method: METHOD_CM, profile: 4, stride: 12, media: { bpp: 3, offset: 5, frame: 0 } }],
  ["cm-media-video", { method: METHOD_CM, profile: 4, stride: 10, media: { bpp: 1, offset: 3, frame: 100 } }],
  ["cm-media-lite", { method: METHOD_CM, profile: 5, stride: 7, media: { bpp: 2, offset: 0, frame: 0 } }],
];

// ---- synthetic raw media -------------------------------------------------------------------
function u32le(v: number) {
  return [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
}
function synthBmp(w: number, h: number): Uint8Array {
  const stride = (w * 3 + 3) & ~3;
  const out = new Uint8Array(54 + stride * h);
  out.set([0x42, 0x4d, ...u32le(out.length), 0, 0, 0, 0, ...u32le(54), ...u32le(40), ...u32le(w), ...u32le(h), 1, 0, 24, 0, ...u32le(0), ...u32le(stride * h)]);
  const r = prng(5);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const o = 54 + y * stride + x * 3;
      out[o] = (x * 3 + (r() * 4)) & 255;
      out[o + 1] = (y * 2 + (r() * 4)) & 255;
      out[o + 2] = ((x + y) + (r() * 4)) & 255;
    }
  return out;
}
function synthWav(frames: number): Uint8Array {
  const out = new Uint8Array(44 + frames * 4);
  out.set([...textBytes("RIFF"), ...u32le(36 + frames * 4), ...textBytes("WAVEfmt "), ...u32le(16), 1, 0, 2, 0, ...u32le(44100), ...u32le(176400), 4, 0, 16, 0, ...textBytes("data"), ...u32le(frames * 4)]);
  const dv = new DataView(out.buffer);
  const r = prng(6);
  for (let i = 0; i < frames; i++) {
    dv.setInt16(44 + i * 4, Math.round(9000 * Math.sin(i * 0.05) + r() * 30), true);
    dv.setInt16(46 + i * 4, Math.round(7000 * Math.sin(i * 0.052) + r() * 30), true);
  }
  return out;
}
function synthY4m(w: number, h: number, frames: number): Uint8Array {
  const head = textBytes(`YUV4MPEG2 W${w} H${h} F25:1 Ip A1:1 C420jpeg\n`);
  const fs = 6 + Math.round(w * h * 1.5);
  const out = new Uint8Array(head.length + fs * frames);
  out.set(head);
  const r = prng(8);
  for (let f = 0; f < frames; f++) {
    const base = head.length + f * fs;
    out.set(textBytes("FRAME\n"), base);
    for (let i = 0; i < w * h * 1.5; i++) out[base + 6 + i] = ((i % w) + f * 2 + (r() * 3)) & 255;
  }
  return out;
}

function samples(): [string, Uint8Array][] {
  const x86 = new Uint8Array(3000);
  const r = prng(7);
  for (let i = 0; i < x86.length; i++) x86[i] = r() < 0.12 ? 0xe8 : (r() * 256) | 0;
  x86[x86.length - 1] = 0xe8;
  x86[x86.length - 3] = 0xe9;
  const abab = new Uint8Array(4000);
  for (let i = 0; i < abab.length; i++) abab[i] = i % 3 === 0 ? 97 : 98;
  const allBytes = new Uint8Array(1024);
  for (let i = 0; i < allBytes.length; i++) allBytes[i] = i & 255;
  const runs = new Uint8Array(200);
  for (let i = 0; i < runs.length; i++) runs[i] = Math.floor(Math.sqrt(i)) & 255; // runs of growing length
  const text = textBytes("The quick brown fox jumps over the lazy dog. ".repeat(80) + "\nSecond line, with, commas, and, fields\n".repeat(40));
  const mixed = new Uint8Array(6000);
  mixed.set(randomBytes(2000, 3), 0);
  mixed.set(text.subarray(0, 2000), 2000);
  mixed.fill(0, 4000, 6000);
  return [
    ["empty", new Uint8Array(0)],
    ["one byte", new Uint8Array([42])],
    ["two bytes", new Uint8Array([0, 255])],
    ["seven equal bytes", new Uint8Array(7).fill(9)],
    ["eight equal bytes", new Uint8Array(8).fill(9)],
    ["20000 zero bytes", new Uint8Array(20000)],
    ["all 256 byte values x4", allBytes],
    ["growing runs", runs],
    ["overlapping period-3 pattern", abab],
    ["random 5000", randomBytes(5000, 11)],
    ["text with repeats", text],
    ["x86-like with trailing opcodes", x86],
    ["mixed random/text/zeros", mixed],
  ];
}

/** 96x96 four-colour GIF made with an independent encoder (omggif) */
const GIF_SAMPLE = "R0lGODlhYABgAIEAAAAAAP8AAAD/AAAA/ywAAAAAYABgAAAC/4QPoRviL4acAx224KPTGqxoDid5CWOCjUhWnipGZArGLb3gjD2/NduzwIAcXcAYIlKQK83Nh+EVoQqmdEnNKDvZpDOIUEW3pW4T8hT+vlP1+DFkY907souulXPxXkccDXaxBtgWNrgR+HH4h1go+EY4ZwjZKPlYB3c4knhCuemo6CkD2okZ82kZalq5N7mK2nqZFzlwFas6y1rGd6Z755oLa7sL3OdrZYesN/wrawxL7NwL3Yz7PCrBrEwbbT2NfVsaDJ5W/F0urW2mfoDuzW4On56M4C5+bc9IvX1cz6lPrtq9c/80BbSQz2BCUQtfHTQRjx4vee8kAuO3b53Fef96uonD+HDixoodBWIA2XBcSnwFc2gsibKlw5UKZaq0yZIUI4A0KQ70ubOmTqGpfo40mokhToJDlTZdxXMpUKLhAMJ8yc0kVY9RJ0x1WrRrWKpfZ0o9KrYW2q1awVYlu9YtV7YxW7yV29bs05uOesbVOxYvwrNXRRaOeBiA38Qks9a1tNgx1n6GJUNsTBmxZc2ZZT2+Cxg038BVJmes3Bnz6YumQ3JezXGz59aRUyOV7U0wbcK4bwtIO1c3atiYgecdLTon6VzGPwcP/Zw53d17lSf/xtg3ce2uY7Mqizy6dfFMs/0Nf3x8+vJqszenvtw6ePXO1zOrzp78/PzNam/jfz9cd/51pxqB3KEzYIK8daYgfvv5FGCD8fFnRH0WwifahREu+B8KGOp3Hn1ZaPiagQCaI1yJEl6nwYnedZiidy4WuCKISUFnX4gUTjbjgRyaaJB7023o4BYP6njkMkguKaRbSfbWY1pP2hYlW0U2iSOJiv1YY46JdakljYGA+aGXspFJ5IQQqshlm3uF6eOVUHqYJotMzulSnTbimeWIZcJZpRgi6mkmlYsMyaachlISaJ+E8tMoeoAeGqOYisLoEJaS/onhlJhuWqenQFYap3maDpqomkbeuaijqdo1KakuFgAAOw==";

export function runSelfTests(): SelfTestResult[] {
  const results: SelfTestResult[] = [];
  const check = (name: string, fn: () => void) => {
    try {
      fn();
      results.push({ name, ok: true });
    } catch (e) {
      results.push({ name, ok: false, detail: e instanceof Error ? e.message : String(e) });
    }
  };

  // ---- v0.5 features -----------------------------------------------------------------------
  const roundTrip5 = (data: Uint8Array, spec: Spec, mustShrink = false) => {
    const a = compressWith(data, spec);
    const { data: back, info } = decompress(a);
    if (!bytesEqual(back, data)) throw new Error("bytes differ");
    if (mustShrink && info.method !== spec.method) throw new Error("engine declined the input");
  };
  for (const [sname, data] of samples()) {
    check(`${sname} via CM5 primed + delta`, () => roundTrip5(data, { method: METHOD_CM5, cm5: { primer: 4, stride: 8 }, transform: TRANSFORM_DELTA2 }));
    check(`${sname} via CM5 lite`, () => roundTrip5(data, { method: METHOD_CM5, cm5: { lite: true } }));
  }
  check("GIF is recompressed and rebuilt bit for bit", () => roundTrip5(fromB64(GIF_SAMPLE), { method: METHOD_GIF }, true));
  check("MP3 frames are split and rebuilt", () => {
    const frames = 60;
    const d = randomBytes(417 * frames, 21);
    for (let i = 0; i < frames; i++) {
      d.set([0xff, 0xfb, 0x90, 0x00], i * 417);
      d.fill(0, i * 417 + 4, i * 417 + 36);
    }
    roundTrip5(d, { method: METHOD_SEG }, true);
  });
  check("MP4 sample tables are transformed and rebuilt", () => {
    const n = 500;
    const d = new Uint8Array(16 + 20 + n * 4 + 20000);
    const v = new DataView(d.buffer);
    const tag = (at: number, s: string) => d.set(textBytes(s), at);
    v.setUint32(0, 16);
    tag(4, "ftypisom");
    v.setUint32(16, 20 + n * 4);
    tag(20, "stsz");
    v.setUint32(32, n);
    for (let i = 0; i < n; i++) v.setUint32(36 + i * 4, 3000 + ((i * 7) % 90));
    d.set(randomBytes(20000, 22), 36 + n * 4);
    v.setUint32(36 + n * 4, 20000);
    roundTrip5(d, { method: METHOD_SEG }, true);
  });
  check("a .zip is opened, compressed solid and every member restored", () => {
    const files = [
      { name: "a.txt", data: textBytes("alpha beta gamma delta ".repeat(100)) },
      { name: "dir/b.txt", data: textBytes("alpha beta gamma delta ".repeat(90)) },
    ];
    const opened = expandZips([{ name: "pack.zip", data: makeZip(files, "r") }]);
    if (opened.opened !== 1 || opened.files.length !== 2) throw new Error("zip was not opened");
    const back = unpack(packFiles(opened.files, { level: "max" }), "pack.nova");
    if (!files.every((f, i) => bytesEqual(back.files[i].data, f.data))) throw new Error("bytes differ");
  });

  // primitives
  check("CRC32 matches the IEEE reference vector (123456789 -> CBF43926)", () => {
    const v = crc32(textBytes("123456789"));
    if (v !== 0xcbf43926) throw new Error("got " + v.toString(16));
  });
  check("varint round-trips 0, 127, 128, 2^32, 2^40", () => {
    const w = new ByteWriter();
    const vals = [0, 1, 127, 128, 16383, 16384, 4294967296, 2 ** 40 + 12345];
    for (const v of vals) w.varint(v);
    const r = new ByteReader(w.result());
    for (const v of vals) if (r.varint() !== v) throw new Error("mismatch at " + v);
  });

  for (const [sname, data] of samples()) {
    for (const [mname, spec] of SPECS) {
      check(`${sname} via ${mname}`, () => {
        const a = compressWith(data, spec, "t.bin");
        const { data: back, info } = decompress(a);
        if (!bytesEqual(back, data)) throw new Error("bytes differ");
        if (info.name !== "t.bin") throw new Error("name lost");
      });
    }
  }

  check("unified engine (max) verifies and round-trips", () => {
    const text = textBytes("log line 2024-01-01 INFO service started ok\n".repeat(300));
    const { archive, report } = compress(text, { level: "max", name: "a.log" });
    if (!report.verified) throw new Error("not verified");
    if (!bytesEqual(decompress(archive).data, text)) throw new Error("bytes differ");
    if (report.reduction < 0.9) throw new Error("expected >90% on trivially repetitive log, got " + report.reduction);
  });

  check("random data is never expanded by more than the header", () => {
    const d = randomBytes(8192, 99);
    const { archive, report } = compress(d, { level: "max" });
    if (archive.length > d.length + 24) throw new Error("expanded by " + (archive.length - d.length));
    if (!bytesEqual(decompress(archive).data, d)) throw new Error("bytes differ");
    if (report.meetsTarget) throw new Error("random data cannot meet the 75% target");
  });

  const victim = textBytes("integrity check payload ".repeat(60));
  const good = compressWith(victim, { method: METHOD_CM, profile: 2 });
  check("bit-flip in payload is detected (CRC32 / structure)", () => {
    const bad = good.slice();
    bad[bad.length - 5] ^= 0x10;
    let failed = false;
    try {
      const r = decompress(bad);
      failed = !bytesEqual(r.data, victim);
      if (failed) throw new Error("silent corruption");
    } catch (e) {
      if (e instanceof Error && e.message === "silent corruption") throw e;
      failed = true;
    }
    if (!failed) throw new Error("corruption went unnoticed");
  });
  check("bit-flip in header is detected", () => {
    const bad = good.slice();
    bad[7] ^= 0x01;
    try {
      decompress(bad);
    } catch {
      return;
    }
    throw new Error("header corruption went unnoticed");
  });
  check("truncated archive is rejected", () => {
    try {
      decompress(good.subarray(0, good.length - 20));
    } catch {
      return;
    }
    throw new Error("truncated archive was accepted");
  });
  check("non-NOVA input is rejected", () => {
    try {
      decompress(textBytes("hello world, definitely not an archive"));
    } catch {
      return;
    }
    throw new Error("accepted garbage");
  });
  // ---- v0.3 features -----------------------------------------------------------------------
  check("legacy v0.1 (LZ) archive still decodes", () => {
    const { data, info } = decompress(fromB64(LEGACY_LZ));
    if (info.version !== 1 || new TextDecoder().decode(data) !== LEGACY_TEXT) throw new Error("legacy LZ mismatch");
  });
  check("legacy v0.2 (CM) archive still decodes", () => {
    const { data, info } = decompress(fromB64(LEGACY_CM));
    if (info.version !== 1 || new TextDecoder().decode(data) !== LEGACY_TEXT) throw new Error("legacy CM mismatch");
  });

  const media: [string, Uint8Array][] = [
    ["BMP 40x30", synthBmp(40, 30)],
    ["WAV stereo 16-bit", synthWav(3000)],
    ["Y4M video", synthY4m(32, 16, 6)],
  ];
  for (const [mname, data] of media) {
    for (const level of ["fast", "balanced", "max"] as Level[]) {
      check(`${mname} round-trips at level ${level}`, () => {
        const { archive, report } = compress(data, { level, name: "m.bin" });
        if (!report.verified) throw new Error("not verified");
        if (!report.analysis.media) throw new Error("media geometry not detected");
        if (!bytesEqual(decompress(archive).data, data)) throw new Error("bytes differ");
      });
    }
    check(`${mname}: media model beats the generic model`, () => {
      const a = compress(data, { level: "max", verify: false }).report;
      const generic = compressWith(data, { method: METHOD_CM, profile: 2 }).length;
      if (a.archiveSize > generic) throw new Error(`media ${a.archiveSize} > generic ${generic}`);
    });
  }

  check("levels are genuinely different (size and strategy)", () => {
    const rows: string[] = [];
    const sizes: Record<string, number> = {};
    const chosen = new Set<string>();
    const sample = synthBmp(48, 40);
    for (const level of ["fast", "balanced", "max"] as Level[]) {
      const { report } = compress(sample, { level, verify: false });
      sizes[level] = report.archiveSize;
      chosen.add(report.chosen);
      rows.push(`${level}=${report.archiveSize}`);
    }
    if (!(sizes.fast > sizes.balanced && sizes.balanced >= sizes.max)) throw new Error("not ordered: " + rows.join(" "));
    if (chosen.size < 2) throw new Error("levels picked the same engine");
    const text = textBytes(Array.from({ length: 500 }, (_, i) => `entry ${i}: user${(i * 7919) % 97}@example.org visited /page/${(i * 31) % 53} in ${i % 9}ms`).join("\n"));
    const t: Record<string, number> = {};
    for (const level of ["fast", "balanced", "max"] as Level[]) t[level] = compress(text, { level, verify: false }).report.archiveSize;
    if (!(t.fast > t.balanced && t.balanced > t.max)) throw new Error(`text not ordered: ${t.fast} ${t.balanced} ${t.max}`);
  });

  for (const [jname, b64] of Object.entries(JPEGS)) {
    check(`JPEG (${jname}) round-trips byte-for-byte`, () => {
      const d = fromB64(b64);
      const { archive, report } = compress(d, { level: "fast" });
      if (!report.verified) throw new Error("not verified");
      if (!bytesEqual(decompress(archive).data, d)) throw new Error("bytes differ");
      const m = inspectArchive(archive).method;
      if (jname !== "progressive" && m !== METHOD_JPEG && m !== METHOD_JPEGX && m !== METHOD_LZR && m !== METHOD_STORED) throw new Error("unexpected method " + m);
    });
  }
  check("JPEG engine reconstructs the exact scan and shrinks the file", () => {
    const d = fromB64(JPEGS.photo);
    const a = compressWith(d, { method: METHOD_JPEG });
    if (inspectArchive(a).method !== METHOD_JPEG) throw new Error("JPEG recompression was not used");
    if (!bytesEqual(decompress(a).data, d)) throw new Error("bytes differ");
    if (a.length > d.length * 0.99) throw new Error(`only ${a.length}/${d.length}`);
  });
  check("corrupt JPEG archive is rejected, never silently wrong", () => {
    const d = fromB64(JPEGS.photo);
    const a = compressWith(d, { method: METHOD_JPEG });
    const bad = a.slice();
    bad[Math.floor(bad.length * 0.6)] ^= 0x44;
    try {
      if (!bytesEqual(decompress(bad).data, d)) throw new Error("silent corruption");
    } catch (e) {
      if (e instanceof Error && e.message === "silent corruption") throw e;
      return;
    }
    throw new Error("corruption accepted");
  });

  check("batch: dedupe + solid groups + extraction", () => {
    const files = [
      { name: "a/one.txt", data: textBytes("alpha beta gamma delta ".repeat(200)) },
      { name: "a/two.txt", data: textBytes("alpha beta gamma epsilon ".repeat(150)) },
      { name: "a/copy-of-one.txt", data: textBytes("alpha beta gamma delta ".repeat(200)) },
      { name: "empty.bin", data: new Uint8Array(0) },
      { name: "img.bmp", data: synthBmp(24, 16) },
      { name: "rand.dat", data: randomBytes(3000, 77) },
      { name: "pic.jpg", data: fromB64(JPEGS.color420) },
    ];
    for (const solid of [false, true]) {
      const { bundle, report } = compressBatch(files, { level: "balanced", solid });
      if (report.duplicates !== 1) throw new Error("duplicate not detected");
      const info = inspectBundle(bundle);
      if (info.entries.length !== files.length) throw new Error("index size");
      const back = extractBundle(bundle);
      files.forEach((f, i) => {
        if (back[i].name !== f.name || !bytesEqual(back[i].data, f.data)) throw new Error(`file ${f.name} differs (solid=${solid})`);
      });
      const only = extractBundle(bundle, new Set([4]));
      if (only.length !== 1 || only[0].name !== "img.bmp") throw new Error("partial extract");
      if (solid && report.groups >= planBatch(files, { solid: false }).tasks.length) throw new Error("solid mode did not group files");
    }
  });
  check("batch: damaged bundle is rejected", () => {
    const files = [{ name: "x.txt", data: textBytes("hello hello hello hello hello ".repeat(30)) }];
    const { bundle } = compressBatch(files, { level: "fast" });
    const bad = bundle.slice();
    bad[8] ^= 0x7f;
    try {
      extractBundle(bad);
    } catch {
      const bad2 = bundle.slice();
      bad2[bad2.length - 2] ^= 0xff;
      try {
        const r = extractBundle(bad2);
        if (!bytesEqual(r[0].data, files[0].data)) throw new Error("silent corruption");
      } catch (e) {
        if (e instanceof Error && e.message === "silent corruption") throw e;
      }
      return;
    }
    throw new Error("index corruption accepted");
  });
  void assembleBundle;

  // ---- v0.4: dedicated engines and the .nova format ---------------------------------------
  const roundTrip = (label: string, data: Uint8Array, method: number) => {
    for (const level of ["fast", "max"] as Level[]) {
      check(`${label} round-trips at level ${level} with its dedicated engine`, () => {
        const a = compressWith(data, { method, level }, "m.bin");
        if (inspectArchive(a).method !== method) throw new Error("engine was not used");
        if (!bytesEqual(decompress(a).data, data)) throw new Error("bytes differ");
      });
    }
  };
  roundTrip("BMP", synthBmp(40, 30), METHOD_PIX);
  roundTrip("BMP with odd width", synthBmp(31, 9), METHOD_PIX);
  roundTrip("Y4M video", synthY4m(48, 32, 4), METHOD_PIX);
  roundTrip("WAV", synthWav(3000), METHOD_WAVE);
  Object.values(JPEGS).forEach((b64, i) => {
    check(`JPEG fixture ${i + 1} is bit-exact through NOVA-JPEG`, () => {
      const data = fromB64(b64);
      const { archive } = compress(data, { level: "max" });
      if (!bytesEqual(decompress(archive).data, data)) throw new Error("bytes differ");
    });
  });
  for (const [name, b64] of Object.entries(CONTAINERS)) {
    check(`${name} is recompressed and rebuilt bit-exactly`, () => {
      const data = fromB64(b64);
      const a = compressWith(data, { method: METHOD_PRECOMP, level: "max" });
      if (inspectArchive(a).method !== METHOD_PRECOMP) throw new Error("not recompressed");
      if (!bytesEqual(decompress(a).data, data)) throw new Error("bytes differ");
      if (a.length >= data.length) throw new Error("no gain");
    });
  }

  const one = textBytes("only one file ".repeat(50));
  check(".nova: one file restores as that file, without a folder", () => {
    const a = packFiles([{ name: "docs/one.txt", data: one }]);
    const r = unpack(a, "one.txt.nova");
    if (r.folder || r.files.length !== 1 || r.files[0].name !== "one.txt" || !bytesEqual(r.files[0].data, one)) throw new Error("wrong layout");
  });
  check(".nova: several files restore into a folder, names kept safe and unique", () => {
    const a = packFiles([
      { name: "a.txt", data: one },
      { name: "a.txt", data: textBytes("different") },
      { name: "../../etc/passwd", data: textBytes("x") },
    ]);
    if (String.fromCharCode(...a.subarray(0, 4)) !== "NOVA") throw new Error("bundle does not use the NOVA magic");
    const r = unpack(a, "set.nova");
    const names = r.files.map((f) => f.name).join("|");
    if (!r.folder || names !== "a.txt|a (2).txt|etc/passwd") throw new Error("got " + names);
  });

  return results;
}

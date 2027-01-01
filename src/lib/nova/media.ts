/**
 * NOVA v0.3 - media detection.
 *
 * Finds the geometry of RAW (uncompressed) images, audio and video so the context-mixing engine can
 * model pixel neighbourhoods instead of treating them as opaque bytes. Formats that are already
 * entropy coded (PNG, GIF, WebP, MP3, MP4, MKV ...) are reported as `packed` - for those only
 * JPEG has a true lossless recompressor (see jpeg.ts).
 */
export type MediaKind = "image" | "audio" | "video";

export interface MediaInfo {
  kind: MediaKind;
  format: string;
  detail: string;
  /** offset of the first sample byte */
  offset: number;
  /** bytes per pixel / sample frame */
  bpp: number;
  /** bytes per row (images, video) or per sample frame (audio) */
  stride: number;
  /** bytes per video frame (0 otherwise) */
  frame: number;
  width: number;
  height: number;
}

const u16 = (d: Uint8Array, o: number) => d[o] | (d[o + 1] << 8);
const u32 = (d: Uint8Array, o: number) => (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;
const i32 = (d: Uint8Array, o: number) => d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24);
const tag = (d: Uint8Array, o: number, s: string) => {
  if (o + s.length > d.length) return false;
  for (let i = 0; i < s.length; i++) if (d[o + i] !== s.charCodeAt(i)) return false;
  return true;
};

function detectBmp(d: Uint8Array): MediaInfo | null {
  if (d.length < 54 || !tag(d, 0, "BM")) return null;
  const off = u32(d, 10);
  const dib = u32(d, 14);
  if (dib < 40) return null;
  const w = i32(d, 18);
  const h = Math.abs(i32(d, 22));
  const bits = u16(d, 28);
  const comp = u32(d, 30);
  if (w <= 0 || h <= 0 || w > 1 << 16 || h > 1 << 16) return null;
  if (![8, 16, 24, 32].includes(bits) || (comp !== 0 && comp !== 3)) return null;
  const stride = (((w * bits + 31) >>> 5) << 2) >>> 0;
  if (off < 54 || off + stride * h > d.length + 4096) return null;
  return { kind: "image", format: "bmp", detail: `BMP ${w}x${h} ${bits}-bit (uncompressed)`, offset: off, bpp: bits / 8, stride, frame: 0, width: w, height: h };
}

function detectPnm(d: Uint8Array): MediaInfo | null {
  if (d.length < 8 || d[0] !== 0x50 || (d[1] !== 0x35 && d[1] !== 0x36)) return null; // P5 / P6
  const color = d[1] === 0x36;
  let p = 2;
  const nums: number[] = [];
  while (nums.length < 3 && p < Math.min(d.length, 300)) {
    const c = d[p];
    if (c === 0x23) {
      while (p < d.length && d[p] !== 10) p++;
    } else if (c >= 48 && c <= 57) {
      let v = 0;
      while (p < d.length && d[p] >= 48 && d[p] <= 57) v = v * 10 + d[p++] - 48;
      nums.push(v);
    } else if (c === 32 || c === 9 || c === 10 || c === 13) p++;
    else return null;
  }
  if (nums.length < 3) return null;
  p++; // single whitespace after maxval
  const [w, h, max] = nums;
  if (w <= 0 || h <= 0 || max <= 0 || max > 65535) return null;
  const bpp = (color ? 3 : 1) * (max > 255 ? 2 : 1);
  return { kind: "image", format: color ? "ppm" : "pgm", detail: `${color ? "PPM" : "PGM"} ${w}x${h} (uncompressed)`, offset: p, bpp, stride: w * bpp, frame: 0, width: w, height: h };
}

function detectTga(d: Uint8Array): MediaInfo | null {
  if (d.length < 19) return null;
  const idLen = d[0];
  const cmap = d[1];
  const type = d[2];
  const w = u16(d, 12);
  const h = u16(d, 14);
  const bits = d[16];
  if (cmap !== 0 || (type !== 2 && type !== 3) || w === 0 || h === 0 || ![8, 16, 24, 32].includes(bits)) return null;
  const off = 18 + idLen;
  const need = (w * h * bits) / 8;
  if (d.length < off + need || d.length > off + need + 65536) return null;
  return { kind: "image", format: "tga", detail: `TGA ${w}x${h} ${bits}-bit (uncompressed)`, offset: off, bpp: bits / 8, stride: (w * bits) / 8, frame: 0, width: w, height: h };
}

function detectWav(d: Uint8Array): MediaInfo | null {
  if (d.length < 44 || !tag(d, 0, "RIFF") || !tag(d, 8, "WAVE")) return null;
  let p = 12;
  let ch = 0;
  let bits = 0;
  let fmt = 0;
  while (p + 8 <= d.length) {
    const size = u32(d, p + 4);
    if (tag(d, p, "fmt ") && p + 24 <= d.length) {
      fmt = u16(d, p + 8);
      ch = u16(d, p + 10);
      bits = u16(d, p + 22);
    } else if (tag(d, p, "data")) {
      if ((fmt !== 1 && fmt !== 3 && fmt !== 0xfffe) || ch < 1 || ch > 16 || bits < 8 || bits > 64 || bits % 8) return null;
      const bpp = (ch * bits) / 8;
      return { kind: "audio", format: "wav", detail: `WAV ${ch}ch ${bits}-bit PCM`, offset: p + 8, bpp, stride: bpp, frame: 0, width: 0, height: 0 };
    }
    p += 8 + size + (size & 1);
  }
  return null;
}

function detectY4m(d: Uint8Array): MediaInfo | null {
  if (!tag(d, 0, "YUV4MPEG2 ")) return null;
  let e = 0;
  while (e < Math.min(d.length, 512) && d[e] !== 10) e++;
  if (d[e] !== 10) return null;
  const header = new TextDecoder().decode(d.subarray(0, e));
  const w = Number(/ W(\d+)/.exec(header)?.[1]);
  const h = Number(/ H(\d+)/.exec(header)?.[1]);
  if (!(w > 0) || !(h > 0)) return null;
  const c = /C(\w+)/.exec(header)?.[1] ?? "420";
  const f = c.startsWith("444") ? 3 : c.startsWith("422") ? 2 : c.startsWith("mono") ? 1 : 1.5;
  const frame = 6 + Math.round(w * h * f);
  return { kind: "video", format: "y4m", detail: `Y4M ${w}x${h} raw video (${c})`, offset: e + 7, bpp: 1, stride: w, frame, width: w, height: h };
}

export function detectMedia(d: Uint8Array): MediaInfo | null {
  try {
    return detectBmp(d) ?? detectPnm(d) ?? detectWav(d) ?? detectY4m(d) ?? detectTga(d);
  } catch {
    return null;
  }
}

/** Already entropy-coded media containers (cannot be re-modelled without decoding them). */
export function detectPackedMedia(d: Uint8Array): string | null {
  if (d.length < 12) return null;
  if (d[0] === 0xff && d[1] === 0xd8 && d[2] === 0xff) return "JPEG image";
  if (tag(d, 0, "\x89PNG")) return "PNG image";
  if (tag(d, 0, "GIF8")) return "GIF image";
  if (tag(d, 0, "RIFF") && tag(d, 8, "WEBP")) return "WebP image";
  if (tag(d, 0, "RIFF") && tag(d, 8, "AVI ")) return "AVI video";
  if (tag(d, 4, "ftyp")) return "MP4 / MOV video";
  if (d[0] === 0x1a && d[1] === 0x45 && d[2] === 0xdf && d[3] === 0xa3) return "Matroska / WebM video";
  if (tag(d, 0, "OggS")) return "Ogg media";
  if (tag(d, 0, "ID3") || (d[0] === 0xff && (d[1] & 0xe0) === 0xe0)) return "MP3 audio";
  if (tag(d, 0, "fLaC")) return "FLAC audio";
  return null;
}

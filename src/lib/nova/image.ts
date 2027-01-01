/**
 * NOVA-PIX v0.4 - lossless predictive coder for raw images and video.
 *
 *  1. several predictors per sample (spatial, colour-guided, motion-compensated temporal),
 *     blended by the inverse of their recent local error,
 *  2. a normalised-LMS stage that corrects the blend from the causal neighbourhood,
 *  3. a per-texture bias correction,
 *  4. the remaining prediction error coded with a mixed-context range coder.
 *
 * Bytes that are not pixels (headers, row padding, frame markers, trailers) are coded with LZR.
 */
import { LZR_MAX, lzrDecode, lzrEncode } from "./lzr";
import { Ent, ResidualCoder } from "./mix";
import { ByteReader, ByteWriter, NovaError, halfLog2 } from "./util";

export interface Plane {
  /** byte offset of the first sample (frame 0) */
  off: number;
  /** bytes between horizontally adjacent samples */
  step: number;
  /** bytes between vertically adjacent samples */
  row: number;
  w: number;
  h: number;
  /** byte delta to an already coded colour channel of the same pixel (0 = none) */
  guide: number;
  /** 0 = first / luma channel, 1 = chroma / other */
  cls: number;
}

export interface PixLayout {
  planes: Plane[];
  frames: number;
  /** bytes from one video frame to the next */
  frameStep: number;
}

const le16 = (d: Uint8Array, o: number) => d[o] | (d[o + 1] << 8);
const le32 = (d: Uint8Array, o: number) => (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;

/** Planes for interleaved pixels; green is coded first and guides the other colour channels. */
export function interleaved(off: number, w: number, h: number, ch: number, row: number): PixLayout {
  const planes: Plane[] = [];
  const order = ch >= 3 ? [1, 0, 2, ...(ch === 4 ? [3] : [])] : ch === 2 ? [0, 1] : [0];
  for (const c of order) planes.push({ off: off + c, step: ch, row, w, h, guide: ch >= 3 && (c === 0 || c === 2) ? 1 - c : 0, cls: c === order[0] ? 0 : 1 });
  return { planes, frames: 1, frameStep: 0 };
}

function validLayout(l: PixLayout, n: number): boolean {
  if (!l.planes.length || l.frames < 1) return false;
  for (const p of l.planes) {
    if (p.w < 1 || p.h < 1 || p.step < 1 || p.row < (p.w - 1) * p.step + 1 || p.off < 0) return false;
    const last = p.off + (l.frames - 1) * l.frameStep + (p.h - 1) * p.row + (p.w - 1) * p.step;
    if (last >= n) return false;
  }
  return true;
}

/** Recognise uncompressed image / video containers. */
export function detectRaster(d: Uint8Array): PixLayout | null {
  const n = d.length;
  if (n < 32) return null;
  let l: PixLayout | null = null;
  if (d[0] === 0x42 && d[1] === 0x4d && n > 54) {
    const off = le32(d, 10);
    const w = le32(d, 18) | 0;
    const h = Math.abs(le32(d, 22) | 0);
    const bits = le16(d, 28);
    const comp = le32(d, 30);
    if (w > 0 && h > 0 && w < 65536 && h < 65536 && (comp === 0 || comp === 3) && (bits === 8 || bits === 24 || bits === 32)) {
      const ch = bits / 8;
      l = interleaved(off, w, h, ch, ((w * ch + 3) >> 2) << 2);
    }
  } else if (d[0] === 0x50 && (d[1] === 0x35 || d[1] === 0x36)) {
    const head = String.fromCharCode(...d.subarray(0, Math.min(n, 128)));
    const m = /^P[56]\s+(?:#[^\n]*\n\s*)*(\d+)\s+(\d+)\s+255\s/.exec(head);
    if (m) {
      const w = +m[1];
      const ch = d[1] === 0x36 ? 3 : 1;
      l = interleaved(m[0].length, w, +m[2], ch, w * ch);
    }
  } else if (String.fromCharCode(...d.subarray(0, 10)) === "YUV4MPEG2 ") {
    const nl = d.indexOf(10);
    if (nl > 0 && nl < 256) {
      const head = String.fromCharCode(...d.subarray(0, nl));
      const w = +(/ W(\d+)/.exec(head)?.[1] ?? 0);
      const h = +(/ H(\d+)/.exec(head)?.[1] ?? 0);
      const c = / C(\S+)/.exec(head)?.[1] ?? "420jpeg";
      const sub = /^420(jpeg|mpeg2|paldv)?$/.test(c) ? [2, 2] : c === "422" ? [2, 1] : c === "444" ? [1, 1] : c === "mono" ? [0, 0] : null;
      const first = nl + 1;
      if (w > 0 && h > 0 && sub && String.fromCharCode(...d.subarray(first, first + 6)) === "FRAME\n") {
        const planes: Plane[] = [{ off: first + 6, step: 1, row: w, w, h, guide: 0, cls: 0 }];
        let size = w * h;
        if (sub[0]) {
          const cw = Math.ceil(w / sub[0]);
          const ch = Math.ceil(h / sub[1]);
          planes.push({ off: first + 6 + size, step: 1, row: cw, w: cw, h: ch, guide: 0, cls: 1 });
          planes.push({ off: first + 6 + size + cw * ch, step: 1, row: cw, w: cw, h: ch, guide: -cw * ch, cls: 1 });
          size += 2 * cw * ch;
        }
        const frameStep = size + 6;
        const frames = Math.floor((n - first) / frameStep);
        if (frames >= 1) l = { planes, frames, frameStep };
      }
    }
  } else if (n > 18 && d[1] === 0 && (d[2] === 2 || d[2] === 3) && (d[16] === 8 || d[16] === 24 || d[16] === 32)) {
    const w = le16(d, 12);
    const h = le16(d, 14);
    const ch = d[16] / 8;
    if (w && h && (d[2] === 3) === (ch === 1)) l = interleaved(18 + d[0], w, h, ch, w * ch);
  }
  return l && validLayout(l, n) ? l : null;
}

// ---------------------------------------------------------------------------
// Motion search (encoder only; the vectors are stored in the stream)
// ---------------------------------------------------------------------------
const BLOCK = 16;

function motionSearch(d: Uint8Array, p: Plane, cur: number, prev: number): Int16Array {
  const bw = Math.ceil(p.w / BLOCK);
  const bh = Math.ceil(p.h / BLOCK);
  const mv = new Int16Array(bw * bh * 2);
  const cost = (bx: number, by: number, dx: number, dy: number, limit: number) => {
    let s = 0;
    const x1 = Math.min(p.w, (bx + 1) * BLOCK);
    const y1 = Math.min(p.h, (by + 1) * BLOCK);
    for (let y = by * BLOCK; y < y1; y++) {
      const ry = Math.min(p.h - 1, Math.max(0, y + dy));
      for (let x = bx * BLOCK; x < x1; x++) {
        const rx = Math.min(p.w - 1, Math.max(0, x + dx));
        s += Math.abs(d[cur + y * p.row + x * p.step] - d[prev + ry * p.row + rx * p.step]);
      }
      if (s >= limit) return s;
    }
    return s;
  };
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const b = (by * bw + bx) * 2;
      let bdx = 0;
      let bdy = 0;
      let best = cost(bx, by, 0, 0, Infinity);
      const tryV = (dx: number, dy: number) => {
        if (Math.abs(dx) > 64 || Math.abs(dy) > 64) return;
        const c = cost(bx, by, dx, dy, best);
        if (c < best) {
          best = c;
          bdx = dx;
          bdy = dy;
        }
      };
      if (bx) tryV(mv[b - 2], mv[b - 1]);
      if (by) tryV(mv[b - bw * 2], mv[b - bw * 2 + 1]);
      for (let dy = -12; dy <= 12; dy += 4) for (let dx = -12; dx <= 12; dx += 4) tryV(dx, dy);
      for (let step = 2; step >= 1; step--) {
        const cx = bdx;
        const cy = bdy;
        for (let dy = -step; dy <= step; dy += step) for (let dx = -step; dx <= step; dx += step) tryV(cx + dx, cy + dy);
      }
      mv[b] = bdx;
      mv[b + 1] = bdy;
    }
  }
  return mv;
}

// ---------------------------------------------------------------------------
// Sample coder
// ---------------------------------------------------------------------------
const NF = 12;

function energyBucket(v: number): number {
  return v < 1 ? 0 : Math.min(15, halfLog2(v + 1));
}

class PixCoder {
  readonly res = new ResidualCoder([16 * 2, 24 * 24 * 2, 256 * 2, 1024 * 2], 16 * 2);
  readonly mvc = new ResidualCoder([2], 2);

  constructor(private readonly ent: Ent, private readonly lite: boolean) {}

  /**
   * Code one plane. `d` holds the file being coded (encoder) or rebuilt (decoder).
   * `ref` is the offset of the same plane in the previous frame (-1 = none).
   */
  plane(d: Uint8Array, p: Plane, base: number, ref: number, mv: Int16Array | null, sx: number, sy: number) {
    const { w, h, step, row, guide, cls } = p;
    const ent = this.ent;
    const res = this.res;
    const lite = this.lite;
    const MAXP = 16;
    const pred = new Float64Array(MAXP);
    const np = 6 + (guide ? 4 : 0) + (ref >= 0 ? 3 : 0);
    // per-predictor error rows (current / previous), padded by 2 on both sides
    let errCur = new Float32Array((w + 4) * np);
    let errPrev = new Float32Array((w + 4) * np);
    let absCur = new Float32Array(w + 4);
    let absPrev = new Float32Array(w + 4);
    const weights = new Float64Array(NF);
    const f = new Float64Array(NF);
    const bias = new Float64Array(4096);
    const count = new Int32Array(4096);
    const motionW = mv ? Math.ceil((w * sx) / BLOCK) : 0;
    const motionH = mv ? mv.length / 2 / motionW : 0;

    // previous-frame sample with motion compensation and edge clamping
    let mdx = 0;
    let mdy = 0;
    const R = (x: number, y: number) => {
      let rx = x + mdx;
      let ry = y + mdy;
      rx = rx < 0 ? 0 : rx >= w ? w - 1 : rx;
      ry = ry < 0 ? 0 : ry >= h ? h - 1 : ry;
      return d[ref + ry * row + rx * step];
    };

    for (let y = 0; y < h; y++) {
      [errCur, errPrev] = [errPrev, errCur];
      [absCur, absPrev] = [absPrev, absCur];
      for (let x = 0; x < w; x++) {
        const at = base + y * row + x * step;
        const hasW = x > 0;
        const hasN = y > 0;
        const W = hasW ? d[at - step] : hasN ? d[at - row] : 128;
        const N = hasN ? d[at - row] : W;
        const NW = hasN && hasW ? d[at - row - step] : N;
        const NE = hasN && x + 1 < w ? d[at - row + step] : N;
        const WW = x > 1 ? d[at - 2 * step] : W;
        const NN = y > 1 ? d[at - 2 * row] : N;
        const NNE = y > 1 && x + 1 < w ? d[at - 2 * row + step] : NE;

        pred[0] = W;
        pred[1] = N;
        pred[2] = W + N - NW;
        pred[3] = W + NE - N;
        pred[4] = NE + N - NNE;
        pred[5] = (W + NE) / 2;
        let k = 6;
        let gdN = 0;
        let gdW = 0;
        if (guide) {
          const g = d[at + guide];
          const gW = hasW ? d[at + guide - step] : hasN ? d[at + guide - row] : g;
          const gN = hasN ? d[at + guide - row] : gW;
          const gNW = hasN && hasW ? d[at + guide - row - step] : gN;
          const gNE = hasN && x + 1 < w ? d[at + guide - row + step] : gN;
          const gE = x + 1 < w ? d[at + guide + step] : g;
          const gS = y + 1 < h ? d[at + guide + row] : g;
          gdW = W + g - gW;
          gdN = N + g - gN;
          pred[k++] = gdW;
          pred[k++] = gdN;
          pred[k++] = g + (W - gW) + (N - gN) - (NW - gNW);
          pred[k++] = (NE + g - gNE + (W + N) / 2 + g - (gE + gS) / 4 - (gW + gN) / 4) / 2;
        }
        let r0 = 0;
        if (ref >= 0) {
          if (mv) {
            const bx = Math.min(motionW - 1, ((x * sx) / BLOCK) | 0);
            const by = Math.min(motionH - 1, ((y * sy) / BLOCK) | 0);
            const b = (by * motionW + bx) * 2;
            mdx = sx === 1 ? mv[b] : Math.round(mv[b] / sx);
            mdy = sy === 1 ? mv[b + 1] : Math.round(mv[b + 1] / sy);
          }
          r0 = R(x, y);
          pred[k++] = r0;
          pred[k++] = r0 + (hasW ? W - R(x - 1, y) : 0);
          pred[k++] = r0 + (hasN ? N - R(x, y - 1) : 0);
        }

        // blend by inverse local error
        const c = x + 2;
        let sum = 0;
        let acc = 0;
        for (let i = 0, a = c * np; i < np; i++, a++) {
          const e = errCur[a - np] + errPrev[a] + errPrev[a - np] + errPrev[a + np] + 0.5 * (errCur[a - 2 * np] + errPrev[a + 2 * np]) + 0.6;
          const wt = 1 / (e * e * e);
          sum += wt;
          acc += wt * pred[i];
        }
        const blend = acc / sum;

        // normalised LMS correction
        let final = blend;
        let norm = 4;
        if (!lite) {
          f[0] = W - blend;
          f[1] = N - blend;
          f[2] = NW - blend;
          f[3] = NE - blend;
          f[4] = WW - blend;
          f[5] = NN - blend;
          f[6] = NNE - blend;
          f[7] = guide ? gdW - blend : 0;
          f[8] = guide ? gdN - blend : 0;
          f[9] = ref >= 0 ? pred[k - 3] - blend : 0;
          f[10] = ref >= 0 ? pred[k - 2] - blend : 0;
          f[11] = ref >= 0 ? pred[k - 1] - blend : 0;
          for (let i = 0; i < NF; i++) {
            final += weights[i] * f[i];
            norm += f[i] * f[i];
          }
          if (final < -8) final = -8;
          else if (final > 263) final = 263;
        }

        const near = absCur[c - 1] + absPrev[c] + 0.6 * (absPrev[c - 1] + absPrev[c + 1]) + 0.4 * (absCur[c - 2] + absPrev[c + 2]);
        const tex = (W > final ? 1 : 0) | (N > final ? 2 : 0) | (NE > final ? 4 : 0) | (NW > final ? 8 : 0) | (NN > final ? 16 : 0) | (WW > final ? 32 : 0) | (ref >= 0 && r0 > final ? 64 : 0);
        const eb = energyBucket(near / 2);
        const bc = tex | ((eb >> 1) << 7);
        const corrected = final + (count[bc] ? bias[bc] / count[bc] : 0);
        let guess = Math.round(corrected);
        guess = guess < 0 ? 0 : guess > 255 ? 255 : guess;

        const spread = Math.abs(W - NW) + Math.abs(N - NW) + Math.abs(N - NE);
        const eW = Math.min(23, Math.round(absCur[c - 1]));
        const eN = Math.min(23, Math.round((absPrev[c] + absPrev[c + 1]) / 2));
        res.ctx[0] = eb * 2 + cls;
        res.ctx[1] = (eW * 24 + eN) * 2 + cls;
        res.ctx[2] = (energyBucket(spread) * 16 + (tex & 15)) * 2 + cls;
        // signed fraction of the prediction plus the guide / temporal disagreement
        const frac = corrected - guess > 0 ? 1 : 0;
        const side = guide ? energyBucket(Math.abs(gdW - gdN)) : ref >= 0 ? energyBucket(Math.abs(r0 - final)) : energyBucket(Math.abs(W - N));
        res.ctx[3] = (side * 16 * 2 + eb * 2 + frac) * 2 + cls;
        const e = res.code(ent, eb * 2 + cls, d[at] - guess);
        const value = guess + e;
        if (value < 0 || value > 255) throw new NovaError("Corrupt NOVA-PIX stream");
        d[at] = value;

        // learn
        for (let i = 0, a = c * np; i < np; i++, a++) errCur[a] = Math.abs(value - pred[i]);
        absCur[c] = Math.abs(e);
        if (!lite) {
          const g = ((ref >= 0 ? 0.012 : 0.002) * (value - final)) / norm;
          for (let i = 0; i < NF; i++) weights[i] += g * f[i];
        }
        bias[bc] += value - final;
        if (++count[bc] === 64) {
          bias[bc] /= 2;
          count[bc] = 32;
        }
      }
    }
  }

  motion(mv: Int16Array, bw: number, cls: number) {
    for (let i = 0; i < mv.length; i++) {
      const left = (i >> 1) % bw ? mv[i - 2] : i >= bw * 2 ? mv[i - bw * 2] : 0;
      this.mvc.ctx[0] = cls ^ (i & 1);
      mv[i] = left + this.mvc.code(this.ent, i & 1, mv[i] - left);
    }
  }
}

function sampleMask(n: number, l: PixLayout): Uint8Array {
  const mask = new Uint8Array(n);
  for (let f = 0; f < l.frames; f++)
    for (const p of l.planes)
      for (let y = 0; y < p.h; y++) {
        const s = p.off + f * l.frameStep + y * p.row;
        for (let x = 0; x < p.w; x++) mask[s + x * p.step] = 1;
      }
  return mask;
}

function codeFrames(coder: PixCoder, d: Uint8Array, l: PixLayout, src: Uint8Array | null, onProgress?: (f: number) => void) {
  const luma = l.planes[0];
  const bw = Math.ceil(luma.w / BLOCK);
  const bh = Math.ceil(luma.h / BLOCK);
  for (let f = 0; f < l.frames; f++) {
    let mv: Int16Array | null = null;
    if (f > 0) {
      mv = src ? motionSearch(src, luma, luma.off + f * l.frameStep, luma.off + (f - 1) * l.frameStep) : new Int16Array(bw * bh * 2);
      coder.motion(mv, bw, 0);
    }
    l.planes.forEach((p, i) => {
      const base = p.off + f * l.frameStep;
      const sx = Math.max(1, Math.round(luma.w / p.w));
      const sy = Math.max(1, Math.round(luma.h / p.h));
      coder.plane(d, p, base, f > 0 ? base - l.frameStep : -1, mv, sx, sy);
      onProgress?.((f + (i + 1) / l.planes.length) / l.frames);
    });
  }
}

export function pixEncode(data: Uint8Array, l: PixLayout, lite = false, onProgress?: (f: number) => void): Uint8Array {
  if (!validLayout(l, data.length)) throw new NovaError("Invalid raster layout");
  const mask = sampleMask(data.length, l);
  let count = 0;
  for (let i = 0; i < mask.length; i++) if (!mask[i]) count++;
  const rest = new Uint8Array(count);
  for (let i = 0, j = 0; i < mask.length; i++) if (!mask[i]) rest[j++] = data[i];

  const w = new ByteWriter(1024);
  w.byte(lite ? 1 : 0);
  w.varint(l.frames);
  w.varint(l.frameStep);
  w.varint(l.planes.length);
  for (const p of l.planes) {
    for (const v of [p.off, p.step, p.row, p.w, p.h]) w.varint(v);
    w.varint(p.guide >= 0 ? p.guide * 2 : -p.guide * 2 - 1);
    w.byte(p.cls);
  }
  const packed = rest.length ? lzrEncode(rest, LZR_MAX) : rest;
  w.varint(rest.length);
  w.varint(packed.length);
  w.bytes(packed);

  const ent = Ent.encoder(data.length >> 1);
  codeFrames(new PixCoder(ent, lite), data.slice(), l, data, onProgress);
  w.bytes(ent.finish());
  return w.result();
}

export function pixDecode(payload: Uint8Array, n: number, onProgress?: (f: number) => void): Uint8Array {
  const r = new ByteReader(payload);
  const lite = r.byte() === 1;
  const frames = r.varint();
  const frameStep = r.varint();
  const np = r.varint();
  if (np < 1 || np > 8 || frames < 1 || frames > n) throw new NovaError("Corrupt NOVA-PIX header");
  const planes: Plane[] = [];
  for (let i = 0; i < np; i++) {
    const off = r.varint();
    const step = r.varint();
    const row = r.varint();
    const w = r.varint();
    const h = r.varint();
    const g = r.varint();
    planes.push({ off, step, row, w, h, guide: g % 2 ? -(g + 1) / 2 : g / 2, cls: r.byte() & 1 });
  }
  const l = { planes, frames, frameStep };
  if (!validLayout(l, n) || planes.some((p) => p.w * p.h * frames > n)) throw new NovaError("Corrupt NOVA-PIX layout");
  const restLen = r.varint();
  const packed = r.bytes(r.varint());
  if (restLen > n) throw new NovaError("Corrupt NOVA-PIX header");
  const rest = restLen ? lzrDecode(packed, restLen) : new Uint8Array(0);
  const out = new Uint8Array(n);
  const mask = sampleMask(n, l);
  for (let i = 0, j = 0; i < n; i++) if (!mask[i]) out[i] = rest[j++];
  codeFrames(new PixCoder(Ent.decoder(payload.subarray(r.pos)), lite), out, l, null, onProgress);
  return out;
}

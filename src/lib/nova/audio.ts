/**
 * NOVA-WAVE v0.4 - lossless audio coder for PCM WAV (8 / 16 / 24 bit).
 *
 * Per channel: an adaptive least-squares predictor (own history plus the other channel), followed
 * by two cascaded normalised-LMS filters that remove what is left, then mixed-context coding of the
 * residual. All arithmetic is plain IEEE-754 so encoder and decoder stay in lock step.
 */
import { LZR_MAX, lzrDecode, lzrEncode } from "./lzr";
import { Ent, ResidualCoder } from "./mix";
import { ByteReader, ByteWriter, NovaError, halfLog2 } from "./util";

export interface PcmLayout {
  off: number;
  channels: number;
  bytes: number;
  frames: number;
}

const le16 = (d: Uint8Array, o: number) => d[o] | (d[o + 1] << 8);
const le32 = (d: Uint8Array, o: number) => (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;
const tag = (d: Uint8Array, o: number) => String.fromCharCode(d[o], d[o + 1], d[o + 2], d[o + 3]);

export function detectPcm(d: Uint8Array): PcmLayout | null {
  if (d.length < 44 || tag(d, 0) !== "RIFF" || tag(d, 8) !== "WAVE") return null;
  let pos = 12;
  let channels = 0;
  let bytes = 0;
  while (pos + 8 <= d.length) {
    const id = tag(d, pos);
    const size = le32(d, pos + 4);
    if (id === "fmt " && size >= 16) {
      const fmt = le16(d, pos + 8);
      if (fmt !== 1 && fmt !== 0xfffe) return null;
      channels = le16(d, pos + 10);
      const bits = le16(d, pos + 22);
      if (bits !== 8 && bits !== 16 && bits !== 24) return null;
      bytes = bits / 8;
    } else if (id === "data") {
      if (!channels || channels > 16) return null;
      const frames = Math.floor(Math.min(size, d.length - pos - 8) / (channels * bytes));
      return frames > 0 ? { off: pos + 8, channels, bytes, frames } : null;
    }
    pos += 8 + size + (size & 1);
  }
  return null;
}

class Nlms {
  private readonly w: Float64Array;
  private readonly hist: Float64Array;
  private at: number;
  private energy = 0;
  constructor(private readonly n: number, private readonly mu: number) {
    this.w = new Float64Array(n);
    this.hist = new Float64Array(n * 2);
    this.at = 0;
  }
  predict(): number {
    const { w, hist, at, n } = this;
    let p = 0;
    for (let i = 0; i < n; i++) p += w[i] * hist[at + i];
    return p;
  }
  update(target: number, predicted: number) {
    const { w, hist, n } = this;
    let at = this.at;
    const g = (this.mu * (target - predicted)) / (this.energy + 100);
    for (let i = 0; i < n; i++) w[i] += g * hist[at + i];
    // ring buffer stored twice so the window is always contiguous
    at = at === 0 ? n - 1 : at - 1;
    const old = hist[at];
    this.energy += target * target - old * old;
    if (this.energy < 0) this.energy = 0;
    hist[at] = target;
    hist[at + n] = target;
    this.at = at;
  }
}

const OWN = 16;
const CROSS = 8;

/** Recursive weighted least squares, solved by Cholesky every few samples. */
class Ols {
  readonly n: number;
  readonly x: Float64Array;
  private readonly w: Float64Array;
  private readonly R: Float64Array;
  private readonly b: Float64Array;
  private readonly L: Float64Array;
  private readonly z: Float64Array;
  private tick = 0;
  constructor(n: number) {
    this.n = n;
    this.x = new Float64Array(n);
    this.w = new Float64Array(n);
    this.w[0] = 1;
    this.R = new Float64Array(n * n);
    this.b = new Float64Array(n);
    this.L = new Float64Array(n * n);
    this.z = new Float64Array(n);
  }
  predict(): number {
    let p = 0;
    for (let i = 0; i < this.n; i++) p += this.w[i] * this.x[i];
    return p;
  }
  update(y: number) {
    const { n, x, R, b } = this;
    const lambda = 0.998;
    for (let i = 0; i < n; i++) {
      const xi = x[i];
      b[i] = lambda * b[i] + xi * y;
      for (let j = 0; j <= i; j++) R[i * n + j] = lambda * R[i * n + j] + xi * x[j];
    }
    if (++this.tick % 16 === 0) this.solve();
  }
  private solve() {
    const { n, R, b, L, z, w } = this;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j <= i; j++) {
        let s = R[i * n + j] + (i === j ? 0.01 : 0);
        for (let k = 0; k < j; k++) s -= L[i * n + k] * L[j * n + k];
        if (i === j) {
          if (!(s > 1e-9)) return;
          L[i * n + i] = Math.sqrt(s);
        } else L[i * n + j] = s / L[j * n + j];
      }
    }
    for (let i = 0; i < n; i++) {
      let s = b[i];
      for (let k = 0; k < i; k++) s -= L[i * n + k] * z[k];
      z[i] = s / L[i * n + i];
    }
    for (let i = n - 1; i >= 0; i--) {
      let s = z[i];
      for (let k = i + 1; k < n; k++) s -= L[k * n + i] * w[k];
      w[i] = s / L[i * n + i];
    }
  }
}

function sampleAt(d: Uint8Array, o: number, bytes: number): number {
  if (bytes === 1) return d[o] - 128;
  if (bytes === 2) return (le16(d, o) << 16) >> 16;
  return ((d[o] | (d[o + 1] << 8) | (d[o + 2] << 16)) << 8) >> 8;
}

function codeSamples(ent: Ent, l: PcmLayout, samples: Int32Array, onProgress?: (f: number) => void) {
  const { channels: ch, bytes, frames } = l;
  const max = 2 ** (bytes * 8 - 1) - 1;
  const res = new ResidualCoder([64 * 2, 64 * 2, 24 * 24], 64);
  const st = Array.from({ length: ch }, () => ({
    ols: new Ols(OWN + (ch > 1 ? CROSS : 0)),
    long: new Nlms(256, 0.002),
    short: new Nlms(16, 0.004),
    slow: 16,
    fast: 16,
    last: 0,
  }));
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < ch; c++) {
      const s = st[c];
      const at = i * ch + c;
      const x = s.ols.x;
      for (let k = 0; k < OWN; k++) x[k] = i > k ? samples[at - (k + 1) * ch] : 0;
      if (ch > 1) {
        // previous channel: the current sample is already known; otherwise use its history
        const o = c > 0 ? c - 1 : 1;
        for (let k = 0; k < CROSS; k++) {
          const j = i - k - (c > 0 ? 0 : 1);
          x[OWN + k] = j >= 0 ? samples[j * ch + o] : 0;
        }
      }
      const p1 = s.ols.predict();
      const p2 = s.long.predict();
      const p3 = s.short.predict();
      let guess = Math.round(p1 + p2 + p3);
      if (guess > max) guess = max;
      else if (guess < -max - 1) guess = -max - 1;

      const a = Math.min(63, halfLog2(s.slow + 1));
      const b = Math.min(63, halfLog2(s.fast + 1));
      res.ctx[0] = a * 2 + (c > 0 ? 1 : 0);
      res.ctx[1] = b * 2 + (c > 0 ? 1 : 0);
      res.ctx[2] = Math.min(23, a >> 1) * 24 + Math.min(23, 32 - Math.clz32(Math.abs(s.last)));
      const e = res.code(ent, a, samples[at] - guess);
      const v = guess + e;
      if (v > max || v < -max - 1) throw new NovaError("Corrupt NOVA-WAVE stream");
      samples[at] = v;

      s.ols.update(v);
      s.long.update(v - p1, p2);
      s.short.update(v - p1 - p2, p3);
      const m = Math.abs(e);
      s.slow += (m - s.slow) / 32;
      s.fast += (m - s.fast) / 4;
      s.last = e;
    }
    if (onProgress && (i & 8191) === 0) onProgress(i / frames);
  }
}

export function waveEncode(data: Uint8Array, l: PcmLayout, onProgress?: (f: number) => void): Uint8Array {
  const count = l.frames * l.channels;
  const end = l.off + count * l.bytes;
  if (end > data.length) throw new NovaError("Invalid PCM layout");
  const samples = new Int32Array(count);
  for (let i = 0; i < count; i++) samples[i] = sampleAt(data, l.off + i * l.bytes, l.bytes);
  const rest = new Uint8Array(data.length - count * l.bytes);
  rest.set(data.subarray(0, l.off));
  rest.set(data.subarray(end), l.off);
  const packed = rest.length ? lzrEncode(rest, LZR_MAX) : rest;
  const w = new ByteWriter(64 + packed.length);
  w.varint(l.off);
  w.byte(l.channels);
  w.byte(l.bytes);
  w.varint(l.frames);
  w.varint(packed.length);
  w.bytes(packed);
  const ent = Ent.encoder(data.length >> 1);
  codeSamples(ent, l, samples, onProgress);
  w.bytes(ent.finish());
  return w.result();
}

export function waveDecode(payload: Uint8Array, n: number, onProgress?: (f: number) => void): Uint8Array {
  const r = new ByteReader(payload);
  const l = { off: r.varint(), channels: r.byte(), bytes: r.byte(), frames: r.varint() };
  const size = l.frames * l.channels * l.bytes;
  if (l.channels < 1 || l.channels > 16 || l.bytes < 1 || l.bytes > 3 || l.off + size > n) throw new NovaError("Corrupt NOVA-WAVE header");
  const packed = r.bytes(r.varint());
  const rest = n - size ? lzrDecode(packed, n - size) : new Uint8Array(0);
  const samples = new Int32Array(l.frames * l.channels);
  codeSamples(Ent.decoder(payload.subarray(r.pos)), l, samples, onProgress);
  const out = new Uint8Array(n);
  out.set(rest.subarray(0, l.off));
  out.set(rest.subarray(l.off), l.off + size);
  for (let i = 0; i < samples.length; i++) {
    const v = l.bytes === 1 ? samples[i] + 128 : samples[i];
    for (let b = 0; b < l.bytes; b++) out[l.off + i * l.bytes + b] = (v >> (b * 8)) & 255;
  }
  return out;
}

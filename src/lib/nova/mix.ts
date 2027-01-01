/**
 * NOVA v0.4 - context-mixing residual coder shared by the image, video, audio and JPEG engines.
 *
 * Every binary decision is predicted by several independent context sets; a small gated neural
 * mixer (online logistic regression) combines them. Only deterministic IEEE operations are used.
 */
import { RangeDecoder, RangeEncoder, detTables } from "./cm";

export class Ent {
  private enc: RangeEncoder | null = null;
  private dec: RangeDecoder | null = null;
  static encoder(capacity: number): Ent {
    const e = new Ent();
    e.enc = new RangeEncoder(capacity);
    return e;
  }
  static decoder(buf: Uint8Array): Ent {
    const e = new Ent();
    e.dec = new RangeDecoder(buf);
    return e;
  }
  get decoding() {
    return this.dec !== null;
  }
  raw(p1: number, b: number): number {
    if (this.enc) {
      this.enc.encode(b, p1);
      return b;
    }
    return (this.dec as RangeDecoder).decode(p1);
  }
  finish(): Uint8Array {
    return (this.enc as RangeEncoder).finish();
  }
}

const MAX_EXP = 26;
const SLOTS = 2 + MAX_EXP + MAX_EXP * 3;

/** Signed integers as: zero? sign, unary exponent, mantissa - each bit mixed over `sizes.length` context sets. */
export class ResidualCoder {
  private readonly n: number;
  private readonly tables: Int32Array[];
  private readonly weights: Float64Array;
  private readonly x: Float64Array;
  private readonly idx: Int32Array;
  private readonly t = detTables();
  /** context value per set; fill before calling `code` */
  readonly ctx: Int32Array;
  private mc = 0;

  constructor(sizes: number[], mixContexts: number) {
    this.n = sizes.length;
    this.tables = sizes.map((s) => new Int32Array(s * SLOTS).fill(1 << 30));
    this.weights = new Float64Array(mixContexts * SLOTS * (this.n + 1)).fill(0.95 / this.n);
    this.x = new Float64Array(this.n + 1);
    this.idx = new Int32Array(this.n);
    this.ctx = new Int32Array(this.n);
  }

  private bit(ent: Ent, slot: number, b: number): number {
    const { SQ, STRETCH, SQ_RES, SQ_LIM } = this.t;
    const n = this.n;
    const x = this.x;
    const w = this.weights;
    const wo = (this.mc * SLOTS + slot) * (n + 1);
    let dot = 0;
    for (let i = 0; i < n; i++) {
      const ix = this.ctx[i] * SLOTS + slot;
      this.idx[i] = ix;
      x[i] = STRETCH[this.tables[i][ix] >>> 19];
    }
    x[n] = 0.5;
    for (let i = 0; i <= n; i++) dot += w[wo + i] * x[i];
    if (dot > 11.9) dot = 11.9;
    else if (dot < -11.9) dot = -11.9;
    const f = (dot + SQ_LIM) * SQ_RES;
    const k = f | 0;
    const p = SQ[k] + (SQ[k + 1] - SQ[k]) * (f - k);
    let p16 = (p * 65536) | 0;
    if (p16 < 16) p16 = 16;
    else if (p16 > 65519) p16 = 65519;
    b = ent.raw(p16, b);
    const err = (b - p) * 0.007;
    for (let i = 0; i <= n; i++) w[wo + i] += err * x[i];
    // state: probability (25 bits) | hit count (6 bits)
    for (let i = 0; i < n; i++) {
      const t = this.tables[i];
      const s = t[this.idx[i]];
      const c = s & 63;
      let pr = s >>> 6;
      pr += (((b << 25) - b - pr) / (c + 1.4)) | 0;
      t[this.idx[i]] = ((pr << 6) | (c < 60 ? c + 1 : c)) | 0;
    }
    return b;
  }

  /** Encode (or, when decoding, ignore `v` and return) one signed integer. */
  code(ent: Ent, mixContext: number, v: number): number {
    this.mc = mixContext;
    if (!this.bit(ent, 0, v !== 0 ? 1 : 0)) return 0;
    const neg = this.bit(ent, 1, v < 0 ? 1 : 0);
    const m = v < 0 ? -v : v;
    const nb = 32 - Math.clz32(m || 1);
    let e = 1;
    while (e < MAX_EXP - 1 && this.bit(ent, 1 + e, nb > e ? 1 : 0)) e++;
    let mag = 1;
    for (let i = e - 2, j = 0; i >= 0; i--, j++) {
      const slot = 2 + MAX_EXP + e * 3 + (j < 2 ? j : 2);
      mag = mag * 2 + this.bit(ent, slot, (m >>> i) & 1);
    }
    return neg ? -mag : mag;
  }
}

/**
 * NOVA v0.3 - shared adaptive binary coding layer.
 *
 * `BitCoder` hides whether we are encoding or decoding: every model calls `coder.bit(model, idx, b)`
 * which returns the (en|de)coded bit. Writing each model ONCE against this interface makes it
 * impossible for the encoder and decoder to drift apart.
 *
 * Probabilities are 16-bit, two-speed (fast + slow average) which adapts quickly yet converges
 * tightly on stationary statistics.
 */
import { RangeDecoder, RangeEncoder } from "./cm";

// reciprocal table for count-based adaptation: rate = 1 / (n + 1.6)
const RATE = new Int32Array(256);
for (let n = 0; n < 256; n++) RATE[n] = Math.floor(65536 / (n + 1.6));
const SLOW_LIMIT = 200;

export class Model {
  readonly a: Uint16Array; // fast estimator (fixed rate 1/16)
  readonly b: Uint16Array; // slow estimator (rate 1/(n+1.6), floor 1/200): exact frequency early, tight later
  readonly n: Uint8Array;
  constructor(readonly size: number) {
    this.a = new Uint16Array(size).fill(32768);
    this.b = new Uint16Array(size).fill(32768);
    this.n = new Uint8Array(size);
  }
}

export interface BitCoder {
  /** code one bit using adaptive probability `idx` of model `m`; returns the bit */
  bit(m: Model, idx: number, b: number): number;
  /** code one equiprobable bit */
  direct(b: number): number;
}

function p1(m: Model, i: number): number {
  let p = (m.a[i] + m.b[i]) >>> 1;
  if (p < 48) p = 48;
  else if (p > 65488) p = 65488;
  return p;
}

function adapt(m: Model, i: number, bit: number) {
  const a = m.a;
  const b = m.b;
  const cnt = m.n[i];
  const r = RATE[cnt];
  if (cnt < SLOW_LIMIT) m.n[i] = cnt + 1;
  if (bit) {
    a[i] += (65535 - a[i]) >> 4;
    b[i] += ((65535 - b[i]) * r) >>> 16;
  } else {
    a[i] -= a[i] >> 4;
    b[i] -= (b[i] * r) >>> 16;
  }
}

export class EncCoder implements BitCoder {
  readonly rc: RangeEncoder;
  constructor(capacity: number) {
    this.rc = new RangeEncoder(capacity);
  }
  bit(m: Model, i: number, b: number): number {
    this.rc.encode(b, p1(m, i));
    adapt(m, i, b);
    return b;
  }
  direct(b: number): number {
    this.rc.encode(b, 32768);
    return b;
  }
  finish(): Uint8Array {
    return this.rc.finish();
  }
}

export class DecCoder implements BitCoder {
  private readonly rd: RangeDecoder;
  constructor(payload: Uint8Array) {
    this.rd = new RangeDecoder(payload);
  }
  bit(m: Model, i: number): number {
    const b = this.rd.decode(p1(m, i));
    adapt(m, i, b);
    return b;
  }
  direct(): number {
    return this.rd.decode(32768);
  }
}

/** MSB-first bit tree of `nbits` bits rooted at `base` (uses base+1 .. base+2^nbits-1). */
export function codeTree(c: BitCoder, m: Model, base: number, nbits: number, v: number): number {
  let node = 1;
  for (let i = nbits - 1; i >= 0; i--) {
    const b = c.bit(m, base + node, (v >>> i) & 1);
    node = (node << 1) | b;
  }
  return node - (1 << nbits);
}

/** LSB-first (reverse) bit tree. */
export function codeTreeRev(c: BitCoder, m: Model, base: number, nbits: number, v: number): number {
  let node = 1;
  let out = 0;
  for (let i = 0; i < nbits; i++) {
    const b = c.bit(m, base + node, (v >>> i) & 1);
    node = (node << 1) | b;
    out |= b << i;
  }
  return out;
}

/** `nbits` equiprobable bits, MSB first (nbits <= 31). */
export function codeDirect(c: BitCoder, nbits: number, v: number): number {
  let out = 0;
  for (let i = nbits - 1; i >= 0; i--) out = out * 2 + c.direct((v >>> i) & 1);
  return out;
}

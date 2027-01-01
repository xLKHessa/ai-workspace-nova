/**
 * NOVA stage 4 (Structural Transformation).
 *
 * Transform 1: x86 CALL/JMP address normalisation. Relative branch targets (E8/E9 rel32) are
 * rewritten as absolute addresses so repeated calls to the same function become identical byte
 * sequences. The opcode bytes are untouched and the scan skips the same 4 bytes in both
 * directions, so the transform is exactly invertible.
 */
export const TRANSFORM_NONE = 0;
export const TRANSFORM_X86 = 1;

/** 2, 3, 4: byte-wise delta against the value 1, 2 or 4 bytes back (numeric binary data). */
export const TRANSFORM_DELTA1 = 2;
export const TRANSFORM_DELTA2 = 3;
export const TRANSFORM_DELTA4 = 4;
const DELTA: Record<number, number> = { 2: 1, 3: 2, 4: 4 };

export function transformName(id: number): string {
  if (DELTA[id]) return `delta-${DELTA[id]}`;
  return id === TRANSFORM_X86 ? "x86 branch normalisation" : "none";
}

function delta(src: Uint8Array, k: number, forward: boolean): Uint8Array {
  const out = src.slice();
  if (forward) for (let i = k; i < out.length; i++) out[i] = src[i] - src[i - k];
  else for (let i = k; i < out.length; i++) out[i] = out[i] + out[i - k];
  return out;
}

export function applyTransform(id: number, data: Uint8Array): Uint8Array {
  if (id === TRANSFORM_NONE) return data;
  if (id === TRANSFORM_X86) return x86(data, true);
  if (DELTA[id]) return delta(data, DELTA[id], true);
  throw new Error("Unknown transform " + id);
}

export function invertTransform(id: number, data: Uint8Array): Uint8Array {
  if (id === TRANSFORM_NONE) return data;
  if (id === TRANSFORM_X86) return x86(data, false);
  if (DELTA[id]) return delta(data, DELTA[id], false);
  throw new Error("Unknown transform " + id);
}

function x86(src: Uint8Array, forward: boolean): Uint8Array {
  const n = src.length;
  const out = src.slice();
  let i = 0;
  while (i + 5 <= n) {
    const op = out[i];
    if (op === 0xe8 || op === 0xe9) {
      const v = (out[i + 1] | (out[i + 2] << 8) | (out[i + 3] << 16) | (out[i + 4] << 24)) >>> 0;
      const r = forward ? (v + i + 5) >>> 0 : (v - (i + 5)) >>> 0;
      out[i + 1] = r & 255;
      out[i + 2] = (r >>> 8) & 255;
      out[i + 3] = (r >>> 16) & 255;
      out[i + 4] = (r >>> 24) & 255;
      i += 5;
    } else i++;
  }
  return out;
}

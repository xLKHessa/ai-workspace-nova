/**
 * NOVA foundation primitives: CRC32, variable-length integers, byte reader/writer.
 * Everything here is written from scratch - no compression libraries involved.
 */

export class NovaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NovaError";
  }
}

// ---------------------------------------------------------------------------
// CRC32 (IEEE 802.3 polynomial 0xEDB88320), table driven, slicing-by-1.
// ---------------------------------------------------------------------------
let CRC_TABLE: Int32Array | null = null;

function crcTable(): Int32Array {
  if (CRC_TABLE) return CRC_TABLE;
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  CRC_TABLE = t;
  return t;
}

export function crc32(data: Uint8Array, seed = 0): number {
  const t = crcTable();
  let c = ~seed;
  for (let i = 0; i < data.length; i++) c = t[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

// ---------------------------------------------------------------------------
// Growable byte writer with LEB128-style varints (7 bits per byte, little endian).
// Varints use arithmetic (not bit ops) so values up to 2^53 are supported.
// ---------------------------------------------------------------------------
export class ByteWriter {
  buf: Uint8Array;
  pos = 0;

  constructor(capacity = 1024) {
    this.buf = new Uint8Array(Math.max(16, capacity));
  }

  private ensure(extra: number) {
    const need = this.pos + extra;
    if (need <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < need) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.pos));
    this.buf = nb;
  }

  byte(b: number) {
    this.ensure(1);
    this.buf[this.pos++] = b;
  }

  bytes(src: Uint8Array) {
    this.ensure(src.length);
    this.buf.set(src, this.pos);
    this.pos += src.length;
  }

  varint(v: number) {
    if (v < 0 || !Number.isFinite(v)) throw new NovaError("varint must be a non-negative finite number");
    this.ensure(8);
    while (v >= 128) {
      this.buf[this.pos++] = (v % 128) | 128;
      v = Math.floor(v / 128);
    }
    this.buf[this.pos++] = v;
  }

  u32(v: number) {
    this.ensure(4);
    this.buf[this.pos++] = v & 255;
    this.buf[this.pos++] = (v >>> 8) & 255;
    this.buf[this.pos++] = (v >>> 16) & 255;
    this.buf[this.pos++] = (v >>> 24) & 255;
  }

  result(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

export class ByteReader {
  pos = 0;
  constructor(public buf: Uint8Array, pos = 0) {
    this.pos = pos;
  }

  get remaining() {
    return this.buf.length - this.pos;
  }

  byte(): number {
    if (this.pos >= this.buf.length) throw new NovaError("Unexpected end of data");
    return this.buf[this.pos++];
  }

  bytes(n: number): Uint8Array {
    if (n < 0 || this.pos + n > this.buf.length) throw new NovaError("Unexpected end of data");
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  varint(): number {
    let result = 0;
    let mul = 1;
    for (let i = 0; i < 8; i++) {
      const b = this.byte();
      result += (b & 127) * mul;
      if (b < 128) return result;
      mul *= 128;
    }
    throw new NovaError("Malformed varint");
  }

  u32(): number {
    const b = this.bytes(4);
    return (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
  }
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** floor(2 * log2(x)) for x >= 1, identical on every JavaScript engine (Math.log2 is not guaranteed to be). */
export function halfLog2(x: number): number {
  const e = 31 - Math.clz32(x);
  return 2 * e + (x >= (1 << e) * Math.SQRT2 ? 1 : 0);
}

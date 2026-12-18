/** Byte-level helpers shared by the package format code. Pure, no DOM. */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function utf8Encode(s: string): Uint8Array {
  return textEncoder.encode(s);
}

export function utf8Decode(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** Best-effort zeroization of sensitive in-memory buffers. */
export function zeroize(buf: Uint8Array): void {
  buf.fill(0);
}

/** Cursor-based reader with strict bounds checking. */
export class ByteReader {
  private view: DataView;
  private pos = 0;
  readonly length: number;

  constructor(buffer: ArrayBuffer | Uint8Array) {
    if (buffer instanceof Uint8Array) {
      this.view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    } else {
      this.view = new DataView(buffer);
    }
    this.length = this.view.byteLength;
  }

  get position(): number {
    return this.pos;
  }

  get remaining(): number {
    return this.length - this.pos;
  }

  private need(n: number): void {
    if (n < 0 || this.pos + n > this.length) {
      throw new RangeError(`read out of bounds: need ${n} at ${this.pos}, length ${this.length}`);
    }
  }

  u8(): number {
    this.need(1);
    return this.view.getUint8(this.pos++);
  }

  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.pos, false);
    this.pos += 2;
    return v;
  }

  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.pos, false);
    this.pos += 4;
    return v;
  }

  u64(): bigint {
    this.need(8);
    const v = this.view.getBigUint64(this.pos, false);
    this.pos += 8;
    return v;
  }

  bytes(n: number): Uint8Array {
    this.need(n);
    const out = new Uint8Array(this.view.buffer, this.view.byteOffset + this.pos, n);
    this.pos += n;
    return out.slice();
  }

  rest(): Uint8Array {
    return this.bytes(this.remaining);
  }
}

/** Cursor-based writer that grows as needed. */
export class ByteWriter {
  private chunks: Uint8Array[] = [];
  private size = 0;

  get length(): number {
    return this.size;
  }

  u8(v: number): this {
    this.push(new Uint8Array([v & 0xff]));
    return this;
  }

  u16(v: number): this {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, false);
    this.push(b);
    return this;
  }

  u32(v: number): this {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, false);
    this.push(b);
    return this;
  }

  u64(v: bigint | number): this {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(v), false);
    this.push(b);
    return this;
  }

  bytes(data: Uint8Array): this {
    this.push(data);
    return this;
  }

  utf8(s: string): this {
    return this.bytes(utf8Encode(s));
  }

  private push(b: Uint8Array): void {
    this.chunks.push(b);
    this.size += b.length;
  }

  toUint8Array(): Uint8Array {
    return concatBytes(this.chunks);
  }

  toArrayBuffer(): ArrayBuffer {
    const out = this.toUint8Array();
    return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
  }
}

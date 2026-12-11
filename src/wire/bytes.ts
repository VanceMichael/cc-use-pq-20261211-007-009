import {createHash} from 'node:crypto';
import {TextDecoder} from 'node:util';

export class FormatError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'FormatError';
  }
}

export function uint(value: number, name: string, max = 0xffff_ffff): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new FormatError('range', name + ' is outside its encoded range');
  }
  return value;
}

export function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function identifier(value: string, name: string): string {
  if (!/^[A-Z0-9][A-Z0-9-]{0,31}$/.test(value)) {
    throw new FormatError('identifier', name + ' must be an uppercase identifier of at most 32 characters');
  }
  return value;
}

export function note(value: string): string {
  if (!value.trim() || Buffer.byteLength(value) > 160 || /\x00|\r|\n/u.test(value)) {
    throw new FormatError('note', 'note must be one nonempty line of at most 160 UTF-8 bytes');
  }
  if (Buffer.from(value).toString('utf8') !== value) {
    throw new FormatError('utf8', 'note cannot be represented as UTF-8');
  }
  return value;
}

export class Reader {
  private cursor = 0;
  constructor(private readonly bytes: Buffer) {}

  take(size: number): Buffer {
    if (size > this.bytes.length - this.cursor) {
      throw new FormatError('short-value', 'field extends beyond its payload');
    }
    const value = this.bytes.subarray(this.cursor, this.cursor + size);
    this.cursor += size;
    return value;
  }

  u8(): number {
    return this.take(1).readUInt8();
  }

  u16(): number {
    return this.take(2).readUInt16BE();
  }

  u32(): number {
    return this.take(4).readUInt32BE();
  }

  text(): string {
    const chunk = this.take(this.u8());
    try {
      return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(chunk);
    } catch {
      throw new FormatError('utf8', 'text field is not valid UTF-8');
    }
  }

  end(): void {
    if (this.cursor !== this.bytes.length) {
      throw new FormatError('trailing-value', 'payload has unconsumed bytes');
    }
  }
}

export class Writer {
  private readonly parts: Buffer[] = [];

  u8(value: number): this {
    const part = Buffer.alloc(1);
    part.writeUInt8(uint(value, 'byte', 0xff));
    this.parts.push(part);
    return this;
  }

  u16(value: number): this {
    const part = Buffer.alloc(2);
    part.writeUInt16BE(uint(value, 'word', 0xffff));
    this.parts.push(part);
    return this;
  }

  u32(value: number): this {
    const part = Buffer.alloc(4);
    part.writeUInt32BE(uint(value, 'integer'));
    this.parts.push(part);
    return this;
  }

  text(value: string): this {
    const part = Buffer.from(value, 'utf8');
    this.u8(part.length);
    this.parts.push(part);
    return this;
  }

  bytes(value: Buffer): this {
    this.parts.push(value);
    return this;
  }

  build(): Buffer {
    return Buffer.concat(this.parts);
  }
}

const crcTable = Uint32Array.from({length: 256}, (_, byte) => {
  let state = byte;
  for (let bit = 0; bit < 8; bit++) {
    state = (state >>> 1) ^ (state & 1 ? 0xedb88320 : 0);
  }
  return state >>> 0;
});

export function crc32(data: Uint8Array): number {
  let crc = 0xffff_ffff;
  for (const octet of data) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ octet) & 255]!;
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

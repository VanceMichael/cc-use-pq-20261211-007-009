import {crc32, FormatError, uint} from './bytes.js';

const SYNC = Buffer.from([0x47, 0x4c, 0x42, 0x31]);
export const HEADER_BYTES = 18;
export const TRAILER_BYTES = 4;
export const MAX_PAYLOAD = 2048;
const MAX_SLICE = 4096;

export interface Envelope {
  offset: number;
  version: number;
  kind: number;
  meter: number;
  serial: number;
  payload: Buffer;
}

export type FrameFaultKind = 'unframed' | 'size' | 'checksum' | 'incomplete';

export interface FrameFault {
  offset: number;
  kind: FrameFaultKind;
  bytes: number;
}

export type FrameItem = {frame: Envelope} | {fault: FrameFault};

export function frameBytes(frame: Omit<Envelope, 'offset'>): Buffer {
  const output = Buffer.alloc(HEADER_BYTES + frame.payload.length + TRAILER_BYTES);
  if (frame.payload.length > MAX_PAYLOAD) {
    throw new FormatError('size', 'payload exceeds the instrument limit');
  }
  SYNC.copy(output);
  output.writeUInt8(uint(frame.version, 'version', 255), 4);
  output.writeUInt8(uint(frame.kind, 'kind', 255), 5);
  output.writeUInt32BE(uint(frame.meter, 'meter'), 6);
  output.writeUInt32BE(uint(frame.serial, 'serial'), 10);
  output.writeUInt32BE(frame.payload.length, 14);
  frame.payload.copy(output, HEADER_BYTES);
  output.writeUInt32BE(crc32(output.subarray(4, -TRAILER_BYTES)), output.length - TRAILER_BYTES);
  return output;
}

export class FrameReader {
  private pending = Buffer.alloc(0);
  private position = 0;
  private skipped = 0;
  private closed = false;
  private next: FrameItem[] = [];

  private consume(bytes: number): void {
    this.pending = this.pending.subarray(bytes);
    this.position += bytes;
  }

  private flushSkip(): void {
    if (!this.skipped) return;
    this.next.push({fault: {kind: 'unframed', offset: this.position - this.skipped, bytes: this.skipped}});
    this.skipped = 0;
  }

  private skip(bytes: number): void {
    this.skipped += bytes;
    this.consume(bytes);
  }

  private align(eof: boolean): boolean {
    const start = this.pending.indexOf(SYNC);
    if (start !== -1) {
      this.skip(start);
      this.flushSkip();
      return true;
    }
    let suffix = Math.min(this.pending.length, SYNC.length - 1);
    while (suffix && !this.pending.subarray(-suffix).equals(SYNC.subarray(0, suffix))) {
      suffix--;
    }
    this.skip(this.pending.length - suffix);
    if (eof) {
      this.flushSkip();
      this.reportIncomplete();
    }
    return false;
  }

  private reportIncomplete(): void {
    if (!this.pending.length) return;
    this.next.push({fault: {kind: 'incomplete', offset: this.position, bytes: this.pending.length}});
    this.consume(this.pending.length);
  }

  private reject(kind: 'size' | 'checksum'): void {
    this.next.push({fault: {kind, offset: this.position, bytes: 1}});
    this.consume(1);
  }

  private read(eof: boolean): void {
    while (this.pending.length) {
      if (!this.align(eof)) return;
      if (this.pending.length < HEADER_BYTES) {
        if (eof) this.reportIncomplete();
        return;
      }
      const length = this.pending.readUInt32BE(14);
      if (length > MAX_PAYLOAD) {
        this.reject('size');
        continue;
      }
      const total = HEADER_BYTES + length + TRAILER_BYTES;
      if (this.pending.length < total) {
        if (eof) this.reportIncomplete();
        return;
      }
      const data = this.pending.subarray(0, total);
      if (data.readUInt32BE(total - TRAILER_BYTES) !== crc32(data.subarray(4, -TRAILER_BYTES))) {
        this.reject('checksum');
        continue;
      }
      this.next.push({frame: {
        offset: this.position,
        version: data.readUInt8(4),
        kind: data.readUInt8(5),
        meter: data.readUInt32BE(6),
        serial: data.readUInt32BE(10),
        payload: Buffer.from(data.subarray(HEADER_BYTES, data.length - TRAILER_BYTES)),
      }});
      this.consume(total);
    }
    if (eof) this.flushSkip();
  }

  push(input: Uint8Array): FrameItem[] {
    if (this.closed) throw new FormatError('stream-closed', 'reader already finished');
    for (let index = 0; index < input.length; index += MAX_SLICE) {
      this.pending = Buffer.concat([this.pending, input.subarray(index, index + MAX_SLICE)]);
      this.read(false);
    }
    return this.drain();
  }

  finish(): FrameItem[] {
    if (this.closed) return [];
    this.closed = true;
    this.read(true);
    return this.drain();
  }

  private drain(): FrameItem[] {
    const items = this.next;
    this.next = [];
    return items;
  }
}

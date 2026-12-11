import {FormatError, Reader, Writer, identifier, note, sha256, uint} from './bytes.js';
import {type Envelope, frameBytes} from './frame.js';

export const CROPS = ['wheat', 'rice', 'maize'] as const;
export type Crop = typeof CROPS[number];
export const TESTS = ['moisture', 'foreignMatter', 'damaged'] as const;
export type Measure = typeof TESTS[number];

export type Examination =
  | {action: 'open'; lot: string; crop: Crop; grams: number}
  | {action: 'reading'; lot: string; round: number; metric: Measure; basisPoints: number}
  | {action: 'close'; lot: string; round: number}
  | {action: 'retest'; lot: string; round: number; reason: string}
  | {action: 'void'; lot: string; round: number; reason: string};

const KINDS = {open: 1, reading: 2, close: 3, retest: 4, void: 5} as const;
export interface InstrumentRecord {
  meter: number;
  serial: number;
  event: Examination;
  digest: string;
}

function select<T>(values: readonly T[], ordinal: number, name: string): T {
  const entry = values[ordinal];
  if (entry === undefined) throw new FormatError('option', 'unknown ' + name);
  return entry;
}

function round(value: number): number {
  uint(value, 'round', 65535);
  if (!value) throw new FormatError('round', 'round numbers begin at one');
  return value;
}

export function decode(frame: Envelope): InstrumentRecord {
  if (frame.version !== 1) throw new FormatError('version', 'unsupported instrument version');
  if (!frame.meter || !frame.serial) {
    throw new FormatError('origin', 'meter and serial must both be nonzero');
  }
  const input = new Reader(frame.payload);
  const lot = identifier(input.text(), 'lot');
  let event: Examination;
  switch (frame.kind) {
    case KINDS.open: {
      const crop = select(CROPS, input.u8(), 'crop');
      const grams = input.u32();
      if (grams < 50 || grams > 20_000) throw new FormatError('mass', 'sample mass is outside 50–20000 grams');
      event = {action: 'open', lot, crop, grams};
      break;
    }
    case KINDS.reading:
      event = {action: 'reading', lot, round: round(input.u16()),
               metric: select(TESTS, input.u8(), 'metric'), basisPoints: uint(input.u16(), 'reading', 10000)};
      break;
    case KINDS.close:
      event = {action: 'close', lot, round: round(input.u16())};
      break;
    case KINDS.retest:
      event = {action: 'retest', lot, round: round(input.u16()), reason: note(input.text())};
      break;
    case KINDS.void:
      event = {action: 'void', lot, round: round(input.u16()), reason: note(input.text())};
      break;
    default:
      throw new FormatError('event-type', 'unknown examination operation');
  }
  input.end();
  return {meter: frame.meter, serial: frame.serial, event, digest: sha256(frameBytes(frame))};
}

export function encode(event: Examination, meter: number, serial: number): Buffer {
  if (!meter || !serial) throw new FormatError('origin', 'meter and serial must both be nonzero');
  const payload = new Writer().text(identifier(event.lot, 'lot'));
  switch (event.action) {
    case 'open':
      if (event.grams < 50 || event.grams > 20_000) throw new FormatError('mass', 'sample mass is outside 50–20000 grams');
      payload.u8(CROPS.indexOf(event.crop)).u32(event.grams);
      break;
    case 'reading':
      payload.u16(round(event.round)).u8(TESTS.indexOf(event.metric)).u16(uint(event.basisPoints, 'reading', 10000));
      break;
    case 'close':
      payload.u16(round(event.round));
      break;
    case 'retest':
    case 'void':
      payload.u16(round(event.round)).text(note(event.reason));
      break;
  }
  return frameBytes({version: 1, kind: KINDS[event.action], meter, serial, payload: payload.build()});
}

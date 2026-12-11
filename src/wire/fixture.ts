import {FormatError, identifier, note, uint} from './bytes.js';
import {CROPS, encode, type Examination, TESTS} from './examination.js';
import {type ExportDeclaration} from './export.js';
import {sha256} from './bytes.js';

interface Specimen {
  meter: number;
  serial: number;
  event: Examination;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new FormatError('fixture', 'each fixture record needs an object');
  }
  return value as Record<string,unknown>;
}

function number(row: Record<string,unknown>, key: string, max?: number): number {
  const value = row[key];
  if (typeof value !== 'number') throw new FormatError('fixture', key + ' must be numeric');
  return uint(value, key, max);
}

function text(row: Record<string,unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== 'string') throw new FormatError('fixture', key + ' must be a string');
  return value;
}

function choice<T extends string>(row: Record<string,unknown>, key: string, values: readonly T[]): T {
  const raw = text(row,key);
  const value = values.find(option => option === raw);
  if (value === undefined) throw new FormatError('fixture', 'unknown ' + key);
  return value;
}

function specimen(input: unknown): Specimen {
  const row = object(input);
  const meter = number(row, 'meter');
  const serial = number(row, 'serial');
  const lot = identifier(text(row, 'lot'), 'lot');
  const action = text(row, 'action');
  let event: Examination;
  if (action === 'open') {
    event = {action, lot, crop: choice(row, 'crop', CROPS), grams: number(row, 'grams')};
  } else {
    const round = number(row, 'round', 65535);
    switch (action) {
      case 'reading':
        event = {action, lot, round, metric: choice(row, 'metric', TESTS),
                 basisPoints: number(row, 'basisPoints', 10000)};
        break;
      case 'close': event = {action, lot, round}; break;
      case 'retest':
      case 'void':
        event = {action, lot, round, reason: note(text(row,'reason'))};
        break;
      default:
        throw new FormatError('fixture', 'unknown fixture action');
    }
  }
  return {meter, serial, event};
}

export function encodeFixture(text: string, batch: string): {buffer: Buffer; declaration: ExportDeclaration} {
  identifier(batch, 'batch');
  if (Buffer.byteLength(text) > 1024 * 1024) throw new FormatError('fixture-limit', 'fixture exceeds 1 MiB');
  const frames: Buffer[] = [];
  const meters = new Set<number>();
  const lots = new Set<string>();
  for (const [index, line] of text.split(/\r?\n/u).entries()) {
    if (!line.trim()) continue;
    let row;
    try {
      row = specimen(JSON.parse(line));
      frames.push(encode(row.event, row.meter, row.serial));
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof FormatError)) throw error;
      throw new FormatError('fixture', 'fixture line ' + (index + 1) + ': ' + error.message);
    }
    meters.add(row.meter);
    if (row.event.action === 'open') lots.add(row.event.lot);
    if (meters.size > 256 || lots.size > 4096 || frames.length > 25_000) {
      throw new FormatError('fixture-limit', 'fixture exceeds the supported instrument count');
    }
  }
  if (!frames.length) throw new FormatError('fixture', 'fixture contains no instrument events');
  const buffer = Buffer.concat(frames);
  return {buffer, declaration: {batch, byteLength: buffer.length, contentDigest: sha256(buffer),
                                meters: [...meters].sort((a,b) => a-b), expectedLots: [...lots].sort()}};
}

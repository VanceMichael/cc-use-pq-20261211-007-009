import {FormatError, identifier, uint} from '../wire/bytes.js';
import {Checkpoint} from './checkpoint.js';
import {compareRounds, inspectBoundary, roundHistory} from '../lab/inspection.js';

export function inspectDesk(checkpoint: Checkpoint, words: readonly string[]): unknown {
  const [action, first, second] = words;
  if (action === 'history' && first && !second) {
    return roundHistory(checkpoint.lot(identifier(first,'lot')));
  }
  if (action === 'compare' && first && second) {
    return compareRounds(checkpoint.lot(identifier(first,'first lot')), checkpoint.lot(identifier(second,'second lot')));
  }
  if (action === 'boundary' && first && second && /^\d+$/.test(second)) {
    return inspectBoundary(checkpoint.lot(identifier(first,'lot')), uint(Number(second),'margin',10000));
  }
  if (action === 'serial' && first && second && /^\d+$/.test(first) && /^\d+$/.test(second)) {
    const meter = uint(Number(first),'meter');
    const serial = uint(Number(second),'serial');
    if (!meter || !serial) throw new FormatError('origin','meter and serial must be nonzero');
    const stored = checkpoint.serial(meter,serial);
    return stored ? {meter,serial,...stored} : {meter,serial,state:'not-seen'};
  }
  throw new FormatError('command','expected history LOT, compare LOT LOT, boundary LOT MARGIN or serial METER SERIAL');
}

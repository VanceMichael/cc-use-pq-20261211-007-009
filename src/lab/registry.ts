import {FormatError} from '../wire/bytes.js';
import {type InstrumentRecord, TESTS} from '../wire/examination.js';
import {activeRound, applyExamination, type Lot, lotPhase, nextExpected, type Rejection} from './lots.js';

export type RegisterResult =
  | {state: 'accepted'; lot: string}
  | {state: 'rejected'; lot: string; code: Rejection; message: string}
  | {state: 'duplicate'; lot: string; original: 'accepted' | 'rejected'}
  | {state: 'conflict'; lot: string; code: 'serial-conflict'; message: string};

export type RecordedResult = Extract<RegisterResult, {state: 'accepted' | 'rejected'}>;

export interface SerialEntry {
  digest: string;
  outcome: RecordedResult;
}

function serialKey(meter: number, serial: number): string {
  return meter + ':' + serial;
}

export interface RegistrySummary {
  lots: number;
  collecting: number;
  failed: number;
  qualified: number;
  void: number;
  acceptedSerials: number;
  rejectedSerials: number;
}

export class Registry {
  private readonly lots = new Map<string, Lot>();
  private readonly serials = new Map<string, SerialEntry>();

  admit(record: InstrumentRecord): RegisterResult {
    const key = serialKey(record.meter, record.serial);
    const previous = this.serials.get(key);
    if (previous) {
      if (previous.digest === record.digest) {
        return {state: 'duplicate', lot: previous.outcome.lot, original: previous.outcome.state};
      }
      return {state: 'conflict', lot: record.event.lot, code: 'serial-conflict',
              message: 'same meter and serial identify a different frame'};
    }

    const lotId = record.event.lot;
    const decision = applyExamination(this.lots.get(lotId), record);
    let outcome: RecordedResult;
    if (decision.accepted) {
      this.lots.set(lotId, decision.lot);
      outcome = {state: 'accepted', lot: lotId};
    } else {
      outcome = {state: 'rejected', lot: lotId, code: decision.code, message: decision.message};
    }
    this.serials.set(key, {digest: record.digest, outcome});
    return outcome;
  }

  lot(id: string): Lot {
    const lot = this.lots.get(id);
    if (!lot) throw new FormatError('not-found', 'sample ID is not in the ledger');
    return structuredClone(lot);
  }

  serial(meter: number, sequence: number): SerialEntry | undefined {
    const value = this.serials.get(serialKey(meter, sequence));
    return value && structuredClone(value);
  }

  summaries(): readonly ReturnType<typeof lotView>[] {
    return [...this.lots.values()].sort((a, b) => a.id.localeCompare(b.id, 'en')).map(lotView);
  }

  totals(): RegistrySummary {
    const stats: RegistrySummary = {lots: this.lots.size, collecting: 0, failed: 0, qualified: 0,
                                   void: 0, acceptedSerials: 0, rejectedSerials: 0};
    for (const lot of this.lots.values()) stats[lotPhase(lot)]++;
    for (const entry of this.serials.values()) {
      if (entry.outcome.state === 'accepted') stats.acceptedSerials++;
      else stats.rejectedSerials++;
    }
    return stats;
  }
}

export function lotView(lot: Lot) {
  const round = activeRound(lot);
  const phase = lotPhase(lot);
  return {
    id: lot.id,
    crop: lot.crop,
    grams: lot.grams,
    meter: lot.intake.meter,
    phase,
    round: round.number,
    readings: TESTS.filter(metric => round.readings[metric]).map(metric => ({
      metric,
      basisPoints: round.readings[metric]!.basisPoints,
      sourceSerial: round.readings[metric]!.serial,
    })),
    ...(round.close ? {verdict: structuredClone(round.close.verdict)} : {}),
    ...(lot.void ? {voidReason: lot.void.reason} : {}),
    next: nextExpected(lot),
  };
}

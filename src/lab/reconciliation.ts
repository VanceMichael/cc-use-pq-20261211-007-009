import {FormatError} from '../wire/bytes.js';
import {type ExportDeclaration} from '../wire/export.js';
import {type RegisterResult} from './registry.js';

type Observation = 'intake' | 'activity' | 'rejected';

export interface MeterReview {
  meter: number;
  firstSerial: number;
  lastSerial: number;
  distinctSerials: number;
  duplicateFrames: number;
  conflictingFrames: number;
  rejectedFrames: number;
  gapCount: number;
  firstGaps: [number, number][];
}

interface MeterState {
  serials: Set<number>;
  duplicate: number;
  conflict: number;
  rejected: number;
}

export interface Reconciliation {
  batch: string;
  sourceDigest: string;
  declaredLots: number;
  observedLots: number;
  missing: string[];
  unexpected: string[];
  rejected: string[];
  unlistedMeters: number[];
  meters: MeterReview[];
}

export class ExportReconciliation {
  private readonly observations = new Map<string, Set<Observation>>();
  private readonly states = new Map<number, MeterState>();
  private readonly unlisted = new Set<number>();

  constructor(private readonly declaration: ExportDeclaration) {}

  noteUnlisted(meter: number): void {
    if (this.unlisted.size >= 256 && !this.unlisted.has(meter)) {
      throw new FormatError('meter-limit', 'too many distinct undeclared meters');
    }
    this.unlisted.add(meter);
  }

  observe(meter: number, serial: number, result: RegisterResult, isIntake: boolean): void {
    let state = this.states.get(meter);
    if (!state) {
      state = {serials: new Set(), duplicate: 0, conflict: 0, rejected: 0};
      this.states.set(meter, state);
    }
    state.serials.add(serial);
    switch (result.state) {
      case 'duplicate': state.duplicate++; break;
      case 'conflict': state.conflict++; break;
      case 'rejected': state.rejected++; break;
    }
    const accepted = result.state === 'accepted' || (result.state === 'duplicate' && result.original === 'accepted');
    const observation = accepted ? isIntake ? 'intake' : 'activity' : 'rejected';
    const known = this.observations.get(result.lot) ?? new Set();
    known.add(observation);
    this.observations.set(result.lot, known);
  }

  report(): Reconciliation {
    const expected = new Set(this.declaration.expectedLots);
    const admitted = [...this.observations].filter(([, seen]) => seen.has('intake')).map(([lot]) => lot);
    const admittedSet = new Set(admitted);
    const rejected = [...this.observations]
      .filter(([, seen]) => seen.has('rejected')).map(([lot]) => lot).sort();
    return {
      batch: this.declaration.batch,
      sourceDigest: this.declaration.contentDigest,
      declaredLots: expected.size,
      observedLots: admitted.length,
      missing: [...expected].filter(lot => !admittedSet.has(lot)).sort(),
      unexpected: admitted.filter(lot => !expected.has(lot)).sort(),
      rejected,
      unlistedMeters: [...this.unlisted].sort((a,b) => a - b),
      meters: this.declaration.meters.map(meter => meterReview(meter, this.states.get(meter))),
    };
  }
}

function meterReview(meter: number, state: MeterState | undefined): MeterReview {
  const serials = [...(state?.serials ?? [])].sort((a,b) => a - b);
  const firstGaps: [number,number][] = [];
  let gapCount = 0;
  for (let index = 1; index < serials.length; index++) {
    const before = serials[index - 1]!;
    const after = serials[index]!;
    if (after <= before + 1) continue;
    if (firstGaps.length < 20) firstGaps.push([before + 1, after - 1]);
    gapCount++;
  }
  return {
    meter,
    firstSerial: serials[0] ?? 0,
    lastSerial: serials.at(-1) ?? 0,
    distinctSerials: serials.length,
    duplicateFrames: state?.duplicate ?? 0,
    conflictingFrames: state?.conflict ?? 0,
    rejectedFrames: state?.rejected ?? 0,
    gapCount,
    firstGaps,
  };
}

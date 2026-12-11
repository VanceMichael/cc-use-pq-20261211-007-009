import {type Lot, type Evidence, lotPhase, activeRound} from './lots.js';
import {TESTS} from '../wire/examination.js';

export function roundHistory(lot: Lot) {
  return {
    lot: lot.id,
    crop: lot.crop,
    status: lotPhase(lot),
    intake: lot.intake,
    rounds: lot.history.map(round => ({
      number: round.number,
      state: round.close ? round.close.verdict.qualified ? 'qualified' : 'failed' : 'collecting',
      readings: TESTS.flatMap(metric => {
        const reading = round.readings[metric];
        return reading ? [{metric, ...reading}] : [];
      }),
      ...(round.retest ? {retest: round.retest} : {}),
      ...(round.close ? {close: round.close} : {}),
    })),
    ...(lot.void ? {withdrawal: lot.void} : {}),
  };
}

type Relation = 'same-sample' | 'different-crop' | 'different-sample';
export function compareRounds(left: Lot, right: Lot) {
  const relation: Relation = left.id === right.id ? 'same-sample'
    : left.crop === right.crop ? 'different-sample' : 'different-crop';
  const before = activeRound(left);
  const after = activeRound(right);
  return {
    left: {lot: left.id, round: before.number, state: lotPhase(left)},
    right: {lot: right.id, round: after.number, state: lotPhase(right)},
    relation,
    differences: TESTS.flatMap(metric => {
      const a = before.readings[metric];
      const b = after.readings[metric];
      if ((!a && !b) || (a && b && a.basisPoints === b.basisPoints)) return [];
      return [{metric, first: a?.basisPoints ?? null, second: b?.basisPoints ?? null}];
    }),
  };
}

export interface BoundaryReport {
  lot: string;
  round: number;
  nearLimit: {metric: string; basisPoints: number; limit: number; availableMargin: number; evidence: Evidence}[];
  phase: ReturnType<typeof lotPhase>;
}

export function inspectBoundary(lot: Lot, margin: number): BoundaryReport {
  const round = activeRound(lot);
  const nearLimit: BoundaryReport['nearLimit'] = [];
  if (round.close) {
    for (const metric of TESTS) {
      const reading = round.readings[metric];
      if (!reading) continue;
      const limit = round.close.verdict.limits[metric];
      if (Math.abs(limit - reading.basisPoints) <= margin) {
        const {meter, serial, digest} = reading;
        nearLimit.push({metric, basisPoints: reading.basisPoints, limit,
                        availableMargin: limit - reading.basisPoints, evidence: {meter, serial, digest}});
      }
    }
  }
  return {lot: lot.id, round: round.number, nearLimit, phase: lotPhase(lot)};
}

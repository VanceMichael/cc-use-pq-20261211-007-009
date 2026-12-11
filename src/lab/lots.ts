import {type Crop, type Examination, type InstrumentRecord, type Measure, TESTS} from '../wire/examination.js';
import {type Verdict, determineVerdict, minimumMass, missingMetrics, requireMeasurements} from './rules.js';

export interface Evidence {
  meter: number;
  serial: number;
  digest: string;
}

export interface Observation extends Evidence {
  basisPoints: number;
}

export interface EndOfRound {
  marks: Evidence;
  verdict: Verdict;
}

export interface Retest {
  marks: Evidence;
  reason: string;
  previousRound: number;
}

export interface VoidNotice {
  marks: Evidence;
  reason: string;
  round: number;
}

export interface Round {
  number: number;
  readings: Partial<Record<Measure, Observation>>;
  retest?: Retest;
  close?: EndOfRound;
}

export interface Lot {
  id: string;
  crop: Crop;
  grams: number;
  intake: Evidence;
  history: Round[];
  void?: VoidNotice;
}

export type Rejection = 'not-found' | 'lot-exists' | 'insufficient-mass' | 'voided' | 'outdated-round'
  | 'wrong-meter' | 'already-measured' | 'not-open' | 'missing-values' | 'retest-not-allowed' | 'retest-limit';
export type LotDecision = {accepted: true; lot: Lot} | {accepted: false; code: Rejection; message: string};

const MAX_ROUNDS = 4;

function refuse(code: Rejection, message: string): LotDecision {
  return {accepted: false, code, message};
}

export function activeRound(lot: Lot): Round {
  return lot.history[lot.history.length - 1]!;
}

export function evidenceOf(record: InstrumentRecord): Evidence {
  return {meter: record.meter, serial: record.serial, digest: record.digest};
}

export function measurements(round: Round): Partial<Record<Measure, number>> {
  const values: Partial<Record<Measure, number>> = {};
  for (const metric of TESTS) {
    const reading = round.readings[metric];
    if (reading !== undefined) values[metric] = reading.basisPoints;
  }
  return values;
}

function open(lot: Lot | undefined, event: Extract<Examination, {action: 'open'}>, marks: Evidence): LotDecision {
  if (lot) return refuse('lot-exists', 'this sample ID already has a permanent intake record');
  if (event.grams < minimumMass(event.crop)) {
    return refuse('insufficient-mass', 'the lot falls short of the sample mass for this crop');
  }
  return {accepted: true, lot: {
    id: event.lot,
    crop: event.crop,
    grams: event.grams,
    intake: marks,
    history: [{number: 1, readings: {}}],
  }};
}

function replaceRound(lot: Lot, round: Round): LotDecision {
  return {accepted: true, lot: {...lot, history: [...lot.history.slice(0, -1), round]}};
}

function addObservation(lot: Lot, round: Round, event: Extract<Examination, {action: 'reading'}>,
                        marks: Evidence): LotDecision {
  if (round.close) return refuse('not-open', 'closed rounds cannot accept further measurements');
  if (round.readings[event.metric]) return refuse('already-measured', 'only one measurement per metric is admitted');
  return replaceRound(lot, {...round, readings: {
    ...round.readings,
    [event.metric]: {...marks, basisPoints: event.basisPoints},
  }});
}

function close(lot: Lot, round: Round, marks: Evidence): LotDecision {
  if (round.close) return refuse('not-open', 'the round already has a verdict');
  const readings = measurements(round);
  const missing = missingMetrics(readings);
  if (missing.length) return refuse('missing-values', 'missing measurements: ' + missing.join(', '));
  const verdict = determineVerdict(lot.crop, requireMeasurements(readings));
  return replaceRound(lot, {...round, close: {marks, verdict}});
}

function retest(lot: Lot, round: Round, marks: Evidence, reason: string): LotDecision {
  if (round.close?.verdict.qualified !== false) {
    return refuse('retest-not-allowed', 'only a completed failed round can open a retest');
  }
  if (lot.history.length >= MAX_ROUNDS) return refuse('retest-limit', 'the lab has exhausted the retest allowance');
  const next: Round = {number: round.number + 1, readings: {},
                       retest: {marks, reason, previousRound: round.number}};
  return {accepted: true, lot: {...lot, history: [...lot.history, next]}};
}

export function applyExamination(existing: Lot | undefined, record: InstrumentRecord): LotDecision {
  const {event} = record;
  const marks = evidenceOf(record);
  if (event.action === 'open') return open(existing, event, marks);
  if (!existing) return refuse('not-found', 'the sample ID has no intake record');
  if (existing.void) return refuse('voided', 'the sample ID was permanently voided');
  if (existing.intake.meter !== record.meter) {
    return refuse('wrong-meter', 'sample events must come from the meter that opened the lot');
  }
  const round = activeRound(existing);
  if (event.round !== round.number) return refuse('outdated-round', 'event round does not match the current round');
  switch (event.action) {
    case 'reading': return addObservation(existing, round, event, marks);
    case 'close': return close(existing, round, marks);
    case 'retest': return retest(existing, round, marks, event.reason);
    case 'void': return {accepted: true, lot: {...existing, void: {marks, reason: event.reason, round: round.number}}};
  }
}

export type LotPhase = 'collecting' | 'failed' | 'qualified' | 'void';

export function lotPhase(lot: Lot): LotPhase {
  if (lot.void) return 'void';
  const round = activeRound(lot);
  if (!round.close) return 'collecting';
  return round.close.verdict.qualified ? 'qualified' : 'failed';
}

export function nextExpected(lot: Lot): string[] {
  const phase = lotPhase(lot);
  if (phase === 'void') return [];
  if (phase === 'qualified') return ['issue', 'void'];
  if (phase === 'failed') return lot.history.length < MAX_ROUNDS ? ['retest', 'void'] : ['void'];
  const missing = missingMetrics(measurements(activeRound(lot)));
  return missing.length ? [...missing, 'void'] : ['close', 'void'];
}

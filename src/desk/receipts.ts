import {FormatError, sha256} from '../wire/bytes.js';
import {TESTS, type Measure} from '../wire/examination.js';
import {activeRound, type Evidence, type Lot, lotPhase} from '../lab/lots.js';

export interface DocumentReading {
  metric: Measure;
  basisPoints: number;
  evidence: Evidence;
}

interface ReceiptBody {
  schema: 1;
  lot: string;
  crop: string;
  grams: number;
  round: number;
  policy: string;
  intake: Evidence;
  readings: DocumentReading[];
  decision: Evidence;
  retestTrail: {
    round: number;
    reason: string;
    request: Evidence;
    previousDecision: Evidence;
    previousFailures: Measure[];
  }[];
}

export interface Receipt extends ReceiptBody {
  digest: string;
}

function sourceOnly(value: Evidence): Evidence {
  return {meter: value.meter, serial: value.serial, digest: value.digest};
}

function bodyDigest(body: ReceiptBody): string {
  // Use a fixed field order for documents that crossed a JSON export boundary.
  return sha256(JSON.stringify({
    schema: body.schema,
    lot: body.lot,
    crop: body.crop,
    grams: body.grams,
    round: body.round,
    policy: body.policy,
    intake: sourceOnly(body.intake),
    readings: body.readings.map(reading => ({
      metric: reading.metric, basisPoints: reading.basisPoints, evidence: sourceOnly(reading.evidence),
    })),
    decision: sourceOnly(body.decision),
    retestTrail: body.retestTrail.map(step => ({
      round: step.round, reason: step.reason, request: sourceOnly(step.request),
      previousDecision: sourceOnly(step.previousDecision), previousFailures: step.previousFailures,
    })),
  }));
}

export function issueReceipt(lot: Lot): Receipt {
  const round = activeRound(lot);
  if (lotPhase(lot) !== 'qualified' || !round.close) {
    throw new FormatError('no-receipt', 'only a current qualified lot can receive a receipt');
  }
  const body: ReceiptBody = {
    schema: 1,
    lot: lot.id,
    crop: lot.crop,
    grams: lot.grams,
    round: round.number,
    policy: round.close.verdict.policy,
    intake: sourceOnly(lot.intake),
    readings: TESTS.map(metric => {
      const reading = round.readings[metric]!;
      return {metric, basisPoints: reading.basisPoints, evidence: sourceOnly(reading)};
    }),
    decision: sourceOnly(round.close.marks),
    retestTrail: lot.history.slice(1).map((later, index) => {
      const previous = lot.history[index]!.close!;
      return {
        round: later.number,
        reason: later.retest!.reason,
        request: sourceOnly(later.retest!.marks),
        previousDecision: sourceOnly(previous.marks),
        previousFailures: [...previous.verdict.failed],
      };
    }),
  };
  return {...body, digest: bodyDigest(body)};
}

export type ReceiptStatus = 'current' | 'withdrawn' | 'unknown' | 'changed' | 'invalid';

export function wellFormedReceipt(value: unknown): value is Receipt {
  if (!value || typeof value !== 'object') return false;
  const receipt = value as Receipt;
  try {
    return receipt.schema === 1 && typeof receipt.lot === 'string' && receipt.digest === bodyDigest(receipt);
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}

export function checkReceipt(receipt: Receipt, lot: Lot | undefined): ReceiptStatus {
  if (!wellFormedReceipt(receipt)) return 'invalid';
  if (!lot || lot.id !== receipt.lot) return 'unknown';
  if (lot.void) {
    const {void: _, ...beforeVoid} = lot;
    return lotPhase(beforeVoid) === 'qualified' && issueReceipt(beforeVoid).digest === receipt.digest
      ? 'withdrawn' : 'changed';
  }
  if (lotPhase(lot) !== 'qualified') return 'changed';
  return issueReceipt(lot).digest === receipt.digest ? 'current' : 'changed';
}

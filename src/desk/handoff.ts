import {FormatError, identifier, sha256} from '../wire/bytes.js';
import {Checkpoint} from './checkpoint.js';
import {activeRound, lotPhase, type Lot} from '../lab/lots.js';
import {issueReceipt, type Receipt} from './receipts.js';

type HoldReason = 'unknown-lot' | 'unclosed' | 'failed' | 'withdrawn' | 'outside-consignment';
type Document = {lot: string; round: number; decisionSerial: number; receipt: Receipt};
export type Hold = {lot: string; reason: HoldReason; round?: number; detail?: string};

export interface Consignment {
  name: string;
  lots: string[];
  includeReceipts: boolean;
}

export interface Handoff {
  name: string;
  listed: number;
  qualified: number;
  holds: Hold[];
  cleared: ReadonlyArray<Omit<Document, 'receipt'> & {digest: string}>;
  receipts?: Receipt[];
  deskDigest: string;
}

export function consignment(raw: unknown): Consignment {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FormatError('consignment', 'consignment lists samples in a JSON object');
  }
  const value = raw as Record<string, unknown>;
  if (typeof value.name !== 'string' || !Array.isArray(value.lots) || typeof value.includeReceipts !== 'boolean') {
    throw new FormatError('consignment', 'consignment requires name, lots and includeReceipts');
  }
  if (!value.lots.length || value.lots.length > 4096) {
    throw new FormatError('consignment', 'consignment must list between 1 and 4096 samples');
  }
  const name = identifier(value.name,'consignment name');
  const lots = value.lots.map((lot: unknown) => {
    if (typeof lot !== 'string') throw new FormatError('consignment', 'sample ID must be a string');
    return identifier(lot,'lot');
  });
  if (new Set(lots).size !== lots.length) throw new FormatError('consignment', 'sample IDs must be unique');
  return {name, lots, includeReceipts: value.includeReceipts};
}

export function findLot(checkpoint: Checkpoint, lot: string): Lot | undefined {
  try {
    return checkpoint.lot(lot);
  } catch (error) {
    if (error instanceof FormatError && error.code === 'not-found') return undefined;
    throw error;
  }
}

function check(lot: Lot | undefined, lotID: string): {hold: Hold} | {document: Document} {
  if (!lot) return {hold: {lot: lotID, reason: 'unknown-lot'}};
  const round = activeRound(lot);
  const base = {lot: lotID, round: round.number};
  switch (lotPhase(lot)) {
    case 'collecting':
      return {hold: {...base, reason: 'unclosed'}};
    case 'failed':
      return {hold: {...base, reason: 'failed', detail: round.close!.verdict.failed.join(', ')}};
    case 'void':
      return {hold: {...base, reason: 'withdrawn', detail: lot.void!.reason}};
    case 'qualified':
      return {document: {...base, decisionSerial: round.close!.marks.serial, receipt: issueReceipt(lot)}};
  }
}

export function makeHandoff(checkpoint: Checkpoint, manifest: Consignment): Handoff {
  const documents: Document[] = [];
  const holds: Hold[] = [];
  for (const lotID of manifest.lots) {
    const outcome = check(findLot(checkpoint,lotID),lotID);
    if ('hold' in outcome) holds.push(outcome.hold);
    else documents.push(outcome.document);
  }
  return {
    name: manifest.name,
    listed: manifest.lots.length,
    qualified: documents.length,
    holds,
    cleared: documents.map(({receipt,...source}) => ({...source,digest:receipt.digest})),
    ...(manifest.includeReceipts ? {receipts: documents.map(doc => doc.receipt)} : {}),
    deskDigest: sha256(checkpoint.serialize()),
  };
}

export function checkHandoff(checkpoint: Checkpoint, manifest: Consignment, previous: Handoff) {
  const current = makeHandoff(checkpoint,manifest);
  if (previous.name !== current.name || !Array.isArray(previous.cleared)) {
    throw new FormatError('handoff', 'hand-off report does not belong to this consignment');
  }
  const before = new Map(previous.cleared.map(entry => [entry.lot,entry]));
  const stillCleared = [];
  const removed = [];
  const added = [];
  for (const entry of current.cleared) {
    const same = before.get(entry.lot);
    if (same?.digest === entry.digest) stillCleared.push(entry.lot);
    else added.push(entry.lot);
    if (same && same.digest !== entry.digest) removed.push({lot:entry.lot,reason:'evidence-changed'});
    before.delete(entry.lot);
  }
  for (const [lot] of before) {
    const reason = current.holds.find(hold => hold.lot === lot)?.reason ?? 'outside-consignment';
    removed.push({lot,reason});
  }
  return {name: current.name, changes: {stillCleared,added,removed}, current};
}

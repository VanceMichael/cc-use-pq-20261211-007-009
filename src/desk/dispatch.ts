import {FormatError, identifier, sha256} from '../wire/bytes.js';
import {Checkpoint} from './checkpoint.js';
import {type Consignment, findLot, type Hold, makeHandoff} from './handoff.js';
import {checkReceipt, issueReceipt, type Receipt, type ReceiptStatus, wellFormedReceipt} from './receipts.js';
import {lotPhase} from '../lab/lots.js';

export type ReleaseReason = 'unknown-lot' | 'withdrawn' | 'not-qualified' | 'evidence-changed';
export interface Release {
  consignment: string;
  lot: string;
  reason: ReleaseReason;
}

export type ConflictReason = 'receipt-issued' | 'lot-issued' | 'credential-missing'
  | 'credential-unreadable' | 'credential-mismatch' | 'over-capacity';
export interface Conflict {
  lot: string;
  reason: ConflictReason;
  detail?: string;
}

export interface HeldPosition {
  lot: string;
  digest: string;
  round: number;
  decisionSerial: number;
}

export interface Issuance {
  sequence: number;
  consignment: string;
  lot: string;
  round: number;
  decisionSerial: number;
  digest: string;
  deskDigest: string;
  receipt: Receipt;
}

export interface Revocation {
  consignment: string;
  lot: string;
  digest: string;
}

interface ConsignmentState {
  name: string;
  capacity: number;
  holds: HeldPosition[];
}

interface BookBody {
  version: 1;
  sequence: number;
  consignments: ConsignmentState[];
  issuances: Issuance[];
  revocations: Revocation[];
}

export interface HoldResult {
  state: 'held';
  consignment: string;
  capacity: number;
  held: string[];
  alreadyHeld: string[];
  alreadyIssued: string[];
  pending: Hold[];
  rejected: {lot: string; reason: 'over-capacity' | 'issued-elsewhere'}[];
  released: Release[];
  remaining: number;
}

export interface ConfirmResult {
  state: 'confirmed' | 'conflict';
  consignment: string;
  capacity: number;
  issued: Issuance[];
  alreadyIssued: string[];
  conflicts: Conflict[];
  confirmable: string[];
  pending: Hold[];
  released: Release[];
  remaining: number;
}

export type PositionView =
  | {lot: string; state: 'held'; digest: string; round: number; validity: 'valid' | 'issued-elsewhere'}
  | {lot: string; state: 'confirmed'; digest: string; round: number; sequence: number; receiptState: ReceiptStatus};

export interface IssuanceView extends Issuance {
  state: 'active' | 'revoked';
  receiptState: ReceiptStatus;
}

const MAX_CONSIGNMENTS = 4096;
const MAX_ISSUANCES = 25_000;
const DIGEST = /^[a-f0-9]{64}$/;

type ClearedEntry = ReturnType<typeof makeHandoff>['cleared'][number];

function key(consignment: string, lot: string, digest: string): string {
  return consignment + '\n' + lot + '\n' + digest;
}

function digestString(value: unknown): value is string {
  return typeof value === 'string' && DIGEST.test(value);
}

function staleHold(checkpoint: Checkpoint, hold: HeldPosition): ReleaseReason | undefined {
  const lot = findLot(checkpoint, hold.lot);
  if (!lot) return 'unknown-lot';
  if (lot.void) return 'withdrawn';
  if (lotPhase(lot) !== 'qualified') return 'not-qualified';
  return issueReceipt(lot).digest === hold.digest ? undefined : 'evidence-changed';
}

function receiptStateOf(checkpoint: Checkpoint, receipt: Receipt): ReceiptStatus {
  return checkReceipt(receipt, findLot(checkpoint, receipt.lot));
}

function credentialMap(raw: unknown): Map<string, unknown> {
  const map = new Map<string, unknown>();
  if (raw === undefined) return map;
  const list = Array.isArray(raw) ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as {receipts?: unknown}).receipts)
      ? (raw as {receipts: unknown[]}).receipts
      : undefined;
  if (!list) {
    throw new FormatError('credentials', 'credentials must be a receipt array or an object with a receipts array');
  }
  for (const item of list) {
    if (!item || typeof item !== 'object' || typeof (item as {lot?: unknown}).lot !== 'string') {
      throw new FormatError('credentials', 'each credential must be a receipt object with a lot ID');
    }
    map.set((item as {lot: string}).lot, item);
  }
  return map;
}

export class DispatchBook {
  private sequence = 0;
  private readonly consignments = new Map<string, ConsignmentState>();
  private readonly issuances: Issuance[] = [];
  private readonly revocations: Revocation[] = [];

  private consignmentFor(name: string, capacity: number): ConsignmentState {
    let consignment = this.consignments.get(name);
    if (!consignment) {
      if (this.consignments.size >= MAX_CONSIGNMENTS) {
        throw new FormatError('book-limit', 'dispatch book reached its consignment capacity');
      }
      consignment = {name, capacity, holds: []};
      this.consignments.set(name, consignment);
    }
    return consignment;
  }

  private revokedSet(): Set<string> {
    return new Set(this.revocations.map(entry => key(entry.consignment, entry.lot, entry.digest)));
  }

  private activeIssuances(): Issuance[] {
    const revoked = this.revokedSet();
    return this.issuances.filter(entry => !revoked.has(key(entry.consignment, entry.lot, entry.digest)));
  }

  private refresh(checkpoint: Checkpoint): Release[] {
    const released: Release[] = [];
    for (const consignment of this.consignments.values()) {
      const kept: HeldPosition[] = [];
      for (const hold of consignment.holds) {
        const reason = staleHold(checkpoint, hold);
        if (reason === undefined) kept.push(hold);
        else released.push({consignment: consignment.name, lot: hold.lot, reason});
      }
      consignment.holds = kept;
    }
    return released;
  }

  hold(checkpoint: Checkpoint, manifest: Consignment): HoldResult {
    const released = this.refresh(checkpoint);
    const consignment = this.consignmentFor(manifest.name, manifest.lots.length);
    const view = makeHandoff(checkpoint, {...manifest, includeReceipts: false});
    const active = this.activeIssuances();
    const own = new Set(active.filter(entry => entry.consignment === consignment.name).map(entry => entry.lot));
    const takenDigests = new Set(active.map(entry => entry.digest));
    const takenLots = new Set(active.map(entry => entry.lot));
    const held: string[] = [];
    const alreadyHeld: string[] = [];
    const alreadyIssued: string[] = [];
    const rejected: HoldResult['rejected'] = [];
    let occupied = own.size + consignment.holds.length;
    for (const entry of view.cleared) {
      if (own.has(entry.lot)) {
        alreadyIssued.push(entry.lot);
        continue;
      }
      if (consignment.holds.some(hold => hold.lot === entry.lot)) {
        alreadyHeld.push(entry.lot);
        continue;
      }
      if (takenDigests.has(entry.digest) || takenLots.has(entry.lot)) {
        rejected.push({lot: entry.lot, reason: 'issued-elsewhere'});
        continue;
      }
      if (occupied >= consignment.capacity) {
        rejected.push({lot: entry.lot, reason: 'over-capacity'});
        continue;
      }
      consignment.holds.push({lot: entry.lot, digest: entry.digest, round: entry.round,
                              decisionSerial: entry.decisionSerial});
      occupied++;
      held.push(entry.lot);
    }
    return {state: 'held', consignment: consignment.name, capacity: consignment.capacity,
            held, alreadyHeld, alreadyIssued, pending: view.holds, rejected, released,
            remaining: consignment.capacity - occupied};
  }

  confirm(checkpoint: Checkpoint, manifest: Consignment, credentials?: unknown): ConfirmResult {
    const released = this.refresh(checkpoint);
    const consignment = this.consignmentFor(manifest.name, manifest.lots.length);
    const supplied = credentialMap(credentials);
    const view = makeHandoff(checkpoint, {...manifest, includeReceipts: true});
    const cleared = new Map(view.cleared.map(entry => [entry.lot, entry]));
    const receipts = new Map((view.receipts ?? []).map(receipt => [receipt.lot, receipt]));
    const active = this.activeIssuances();
    const ownLots = new Map(active.filter(entry => entry.consignment === consignment.name).map(entry => [entry.lot, entry]));
    const conflicts: Conflict[] = [];
    const confirmable: string[] = [];
    const alreadyIssued: string[] = [];
    const plan: {lot: string; entry: ClearedEntry; receipt: Receipt; upgrade: boolean}[] = [];
    const before = ownLots.size + consignment.holds.length;
    let occupied = before;
    for (const lotID of manifest.lots) {
      if (ownLots.has(lotID)) {
        alreadyIssued.push(lotID);
        continue;
      }
      const entry = cleared.get(lotID);
      if (!entry) continue;
      const receipt = receipts.get(lotID)!;
      const sameDigest = active.find(activeEntry => activeEntry.digest === entry.digest);
      if (sameDigest) {
        conflicts.push({lot: lotID, reason: 'receipt-issued', detail: sameDigest.consignment});
        continue;
      }
      const sameLot = active.find(activeEntry => activeEntry.lot === lotID);
      if (sameLot) {
        conflicts.push({lot: lotID, reason: 'lot-issued', detail: sameLot.consignment});
        continue;
      }
      if (receipt.retestTrail.length > 0) {
        const provided = supplied.get(lotID);
        if (provided === undefined) {
          conflicts.push({lot: lotID, reason: 'credential-missing'});
          continue;
        }
        if (!wellFormedReceipt(provided)) {
          conflicts.push({lot: lotID, reason: 'credential-unreadable'});
          continue;
        }
        if (provided.digest !== entry.digest) {
          conflicts.push({lot: lotID, reason: 'credential-mismatch'});
          continue;
        }
      }
      const upgrade = consignment.holds.some(hold => hold.lot === lotID);
      if (!upgrade) {
        if (occupied >= consignment.capacity) {
          conflicts.push({lot: lotID, reason: 'over-capacity'});
          continue;
        }
        occupied++;
      }
      plan.push({lot: lotID, entry, receipt, upgrade});
      confirmable.push(lotID);
    }
    const pending = view.holds.filter(hold => !alreadyIssued.includes(hold.lot));
    const base = {consignment: consignment.name, capacity: consignment.capacity, alreadyIssued, pending, released};
    if (conflicts.length > 0) {
      return {state: 'conflict', ...base, conflicts, confirmable, issued: [],
              remaining: consignment.capacity - before};
    }
    const deskDigest = sha256(checkpoint.serialize());
    const issued: Issuance[] = [];
    for (const item of plan) {
      const issuance: Issuance = {
        sequence: this.sequence + 1,
        consignment: consignment.name,
        lot: item.lot,
        round: item.entry.round,
        decisionSerial: item.entry.decisionSerial,
        digest: item.entry.digest,
        deskDigest,
        receipt: item.receipt,
      };
      this.sequence = issuance.sequence;
      this.issuances.push(issuance);
      issued.push(issuance);
    }
    if (issued.length > 0) {
      const done = new Set(issued.map(issuance => issuance.lot));
      consignment.holds = consignment.holds.filter(hold => !done.has(hold.lot));
    }
    return {state: 'confirmed', ...base, conflicts: [], confirmable: [], issued,
            remaining: consignment.capacity - occupied};
  }

  release(name: string, lot: string): {consignment: string; lot: string; released: 'held' | 'confirmed'; digest: string} {
    const consignment = this.consignments.get(name);
    if (!consignment) throw new FormatError('not-found', 'consignment has no dispatch record');
    const holdIndex = consignment.holds.findIndex(hold => hold.lot === lot);
    if (holdIndex >= 0) {
      const [hold] = consignment.holds.splice(holdIndex, 1);
      return {consignment: name, lot, released: 'held', digest: hold!.digest};
    }
    const issuance = this.activeIssuances().find(entry => entry.consignment === name && entry.lot === lot);
    if (!issuance) throw new FormatError('not-held', 'the consignment has no position for this sample');
    this.revocations.push({consignment: name, lot, digest: issuance.digest});
    return {consignment: name, lot, released: 'confirmed', digest: issuance.digest};
  }

  issuedView(checkpoint: Checkpoint): {issuances: IssuanceView[]} {
    const revoked = this.revokedSet();
    return {
      issuances: this.issuances.map(issuance => ({
        ...structuredClone(issuance),
        state: revoked.has(key(issuance.consignment, issuance.lot, issuance.digest)) ? 'revoked' as const : 'active' as const,
        receiptState: receiptStateOf(checkpoint, issuance.receipt),
      })),
    };
  }

  quotaView(checkpoint: Checkpoint) {
    const released = this.refresh(checkpoint);
    const active = this.activeIssuances();
    const takenDigests = new Set(active.map(entry => entry.digest));
    const takenLots = new Set(active.map(entry => entry.lot));
    return {
      consignments: [...this.consignments.values()].map(consignment => {
        const own = active.filter(entry => entry.consignment === consignment.name);
        const positions: PositionView[] = [
          ...consignment.holds.map((hold): PositionView => ({
            lot: hold.lot,
            state: 'held',
            digest: hold.digest,
            round: hold.round,
            validity: takenDigests.has(hold.digest) || takenLots.has(hold.lot) ? 'issued-elsewhere' : 'valid',
          })),
          ...own.map((issuance): PositionView => ({
            lot: issuance.lot,
            state: 'confirmed',
            digest: issuance.digest,
            round: issuance.round,
            sequence: issuance.sequence,
            receiptState: receiptStateOf(checkpoint, issuance.receipt),
          })),
        ];
        return {
          name: consignment.name,
          capacity: consignment.capacity,
          confirmed: own.length,
          held: consignment.holds.length,
          remaining: consignment.capacity - own.length - consignment.holds.length,
          positions,
        };
      }),
      released,
    };
  }

  serialize(): string {
    const body: BookBody = {
      version: 1,
      sequence: this.sequence,
      consignments: [...this.consignments.values()].map(consignment => ({
        name: consignment.name,
        capacity: consignment.capacity,
        holds: consignment.holds,
      })),
      issuances: this.issuances,
      revocations: this.revocations,
    };
    return JSON.stringify({body, digest: sha256(JSON.stringify(body))});
  }

  static parse(raw: string): DispatchBook {
    let stored: {body: BookBody; digest: string};
    try {
      stored = JSON.parse(raw) as {body: BookBody; digest: string};
    } catch {
      throw new FormatError('book-json', 'the dispatch book is not valid JSON');
    }
    if (!stored || typeof stored !== 'object' || !stored.body || typeof stored.body !== 'object'
        || stored.body.version !== 1 || !Array.isArray(stored.body.consignments)
        || !Array.isArray(stored.body.issuances) || !Array.isArray(stored.body.revocations)) {
      throw new FormatError('book-version', 'the dispatch book has an unsupported format');
    }
    const body = stored.body;
    if (sha256(JSON.stringify(body)) !== stored.digest) {
      throw new FormatError('book-digest', 'the dispatch book does not match its stored digest');
    }
    if (body.consignments.length > MAX_CONSIGNMENTS || body.issuances.length > MAX_ISSUANCES
        || body.revocations.length > MAX_ISSUANCES) {
      throw new FormatError('book-limit', 'the stored dispatch book is over capacity');
    }
    const book = new DispatchBook();
    for (const entry of body.consignments) {
      const consignment = validConsignment(entry);
      if (book.consignments.has(consignment.name)) {
        throw new FormatError('book-replay', 'duplicate consignment record');
      }
      book.consignments.set(consignment.name, consignment);
    }
    body.issuances.forEach((entry, index) => {
      const issuance = validIssuance(entry);
      if (issuance.sequence !== index + 1) {
        throw new FormatError('book-replay', 'issuance sequence is not in order');
      }
      if (!book.consignments.has(issuance.consignment)) {
        throw new FormatError('book-replay', 'issuance references an unknown consignment');
      }
      book.issuances.push(issuance);
    });
    book.sequence = body.issuances.length;
    if (body.sequence !== book.sequence) {
      throw new FormatError('book-replay', 'stored sequence does not match the issuance log');
    }
    for (const entry of body.revocations) {
      const revocation = validRevocation(entry);
      const target = book.issuances.find(issuance => issuance.consignment === revocation.consignment
        && issuance.lot === revocation.lot && issuance.digest === revocation.digest);
      if (!target) throw new FormatError('book-replay', 'revocation references an unknown issuance');
      if (book.revocations.some(done => key(done.consignment, done.lot, done.digest)
          === key(revocation.consignment, revocation.lot, revocation.digest))) {
        throw new FormatError('book-replay', 'duplicate revocation');
      }
      book.revocations.push(revocation);
    }
    const active = book.activeIssuances();
    if (new Set(active.map(entry => entry.digest)).size !== active.length
        || new Set(active.map(entry => entry.lot)).size !== active.length) {
      throw new FormatError('book-replay', 'two active handoffs share a credential or a sample');
    }
    for (const consignment of book.consignments.values()) {
      const own = active.filter(entry => entry.consignment === consignment.name);
      if (new Set(consignment.holds.map(hold => hold.lot)).size !== consignment.holds.length) {
        throw new FormatError('book-replay', 'duplicate held sample');
      }
      if (consignment.holds.some(hold => own.some(entry => entry.lot === hold.lot))) {
        throw new FormatError('book-replay', 'a held position duplicates a confirmed sample');
      }
      if (own.length + consignment.holds.length > consignment.capacity) {
        throw new FormatError('book-replay', 'consignment exceeds its manifest capacity');
      }
    }
    return book;
  }
}

function validConsignment(value: unknown): ConsignmentState {
  const entry = value as ConsignmentState;
  try {
    if (!entry || typeof entry.name !== 'string' || !Number.isInteger(entry.capacity)
        || entry.capacity < 1 || entry.capacity > 4096 || !Array.isArray(entry.holds)) {
      throw 0;
    }
    identifier(entry.name, 'consignment name');
    const holds = entry.holds.map(hold => {
      if (!hold || typeof hold.lot !== 'string' || !digestString(hold.digest)
          || !Number.isInteger(hold.round) || hold.round < 1
          || !Number.isInteger(hold.decisionSerial) || hold.decisionSerial < 1) {
        throw 0;
      }
      identifier(hold.lot, 'lot');
      return {lot: hold.lot, digest: hold.digest, round: hold.round, decisionSerial: hold.decisionSerial};
    });
    return {name: entry.name, capacity: entry.capacity, holds};
  } catch {
    throw new FormatError('book-entry', 'a consignment record is malformed');
  }
}

function validIssuance(value: unknown): Issuance {
  const entry = value as Issuance;
  try {
    if (!entry || !Number.isInteger(entry.sequence) || entry.sequence < 1
        || typeof entry.consignment !== 'string' || typeof entry.lot !== 'string'
        || !Number.isInteger(entry.round) || entry.round < 1
        || !Number.isInteger(entry.decisionSerial) || entry.decisionSerial < 1
        || !digestString(entry.digest) || !digestString(entry.deskDigest)) {
      throw 0;
    }
    identifier(entry.consignment, 'consignment name');
    identifier(entry.lot, 'lot');
    if (!wellFormedReceipt(entry.receipt) || entry.receipt.lot !== entry.lot
        || entry.receipt.digest !== entry.digest) {
      throw 0;
    }
    return {sequence: entry.sequence, consignment: entry.consignment, lot: entry.lot, round: entry.round,
            decisionSerial: entry.decisionSerial, digest: entry.digest, deskDigest: entry.deskDigest,
            receipt: entry.receipt};
  } catch {
    throw new FormatError('book-entry', 'an issuance record is malformed');
  }
}

function validRevocation(value: unknown): Revocation {
  const entry = value as Revocation;
  try {
    if (!entry || typeof entry.consignment !== 'string' || typeof entry.lot !== 'string'
        || !digestString(entry.digest)) {
      throw 0;
    }
    identifier(entry.consignment, 'consignment name');
    identifier(entry.lot, 'lot');
    return {consignment: entry.consignment, lot: entry.lot, digest: entry.digest};
  } catch {
    throw new FormatError('book-entry', 'a revocation record is malformed');
  }
}

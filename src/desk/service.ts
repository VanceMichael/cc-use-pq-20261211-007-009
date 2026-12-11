import {FormatError, identifier} from '../wire/bytes.js';
import {FrameReader, type FrameItem} from '../wire/frame.js';
import {decode} from '../wire/examination.js';
import {Checkpoint} from './checkpoint.js';
import {checkReceipt, issueReceipt, type Receipt} from './receipts.js';
import {ExportVerification, type ExportDeclaration} from '../wire/export.js';
import {ExportReconciliation} from '../lab/reconciliation.js';
import {checkHandoff, consignment, type Handoff, makeHandoff} from './handoff.js';
import {type DispatchBook} from './dispatch.js';
import {inspectDesk} from './inspection.js';
import {lotView} from '../lab/registry.js';

type Outcome = 'accepted' | 'rejected' | 'duplicate' | 'conflict' | 'wire-fault' | 'entry-fault' | 'undeclared-meter';
interface Finding {
  offset: number;
  state: Exclude<Outcome, 'accepted'>;
  code: string;
  lot?: string;
}
interface IntakeReport {
  bytes: number;
  counts: Record<Outcome, number>;
  findings: Finding[];
  truncatedFindings: number;
  reconciliation?: ReturnType<ExportReconciliation['report']>;
}

const MAX_FINDINGS = 200;
const MAX_FILE_BYTES = 32 * 1024 * 1024;

export class IntakeService {
  constructor(private checkpoint = new Checkpoint()) {}

  async ingest(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
               declaration?: ExportDeclaration): Promise<IntakeReport> {
    const verification = declaration && new ExportVerification(declaration);
    const reconciliation = declaration && new ExportReconciliation(declaration);
    const staged = Checkpoint.parse(this.checkpoint.serialize());
    const report: IntakeReport = {
      bytes: 0,
      counts: {accepted: 0, rejected: 0, duplicate: 0, conflict: 0, 'wire-fault': 0, 'entry-fault': 0, 'undeclared-meter': 0},
      findings: [],
      truncatedFindings: 0,
    };
    const finding = (value: Finding) => {
      report.counts[value.state]++;
      if (report.findings.length < MAX_FINDINGS) report.findings.push(value);
      else report.truncatedFindings++;
    };
    const apply = (item: FrameItem) => {
      if ('fault' in item) {
        finding({offset: item.fault.offset, state: 'wire-fault', code: item.fault.kind});
        return;
      }
      const {frame} = item;
      let record;
      try {
        record = decode(frame);
      } catch (error) {
        if (!(error instanceof FormatError)) throw error;
        finding({offset: frame.offset, state: 'entry-fault', code: error.code});
        return;
      }
      if (verification && !verification.allows(record.meter)) {
        reconciliation!.noteUnlisted(record.meter);
        finding({offset: frame.offset, state: 'undeclared-meter', code: 'undeclared-meter', lot: record.event.lot});
        return;
      }
      const result = staged.append(record);
      reconciliation?.observe(record.meter, record.serial, result, record.event.action === 'open');
      if (result.state === 'accepted') report.counts.accepted++;
      else finding({offset: frame.offset, state: result.state,
                    code: 'code' in result ? result.code : result.original, lot: result.lot});
    };
    const reader = new FrameReader();
    for await (const chunk of chunks) {
      report.bytes += chunk.length;
      if (report.bytes > MAX_FILE_BYTES) {
        throw new FormatError('input-limit', 'instrument export exceeds 32 MiB');
      }
      verification?.observe(chunk);
      reader.push(chunk).forEach(apply);
    }
    reader.finish().forEach(apply);
    verification?.finish();
    if (reconciliation) report.reconciliation = reconciliation.report();
    this.checkpoint = staged;
    return report;
  }

  serialize(): string {
    return this.checkpoint.serialize();
  }

  verify(receipt: Receipt) {
    if (!receipt || typeof receipt.lot !== 'string') return 'invalid';
    let lot;
    try {
      lot = this.checkpoint.lot(receipt.lot);
    } catch (error) {
      if (!(error instanceof FormatError) || error.code !== 'not-found') throw error;
    }
    return checkReceipt(receipt, lot);
  }

  receipt(lot: string) {
    return issueReceipt(this.checkpoint.lot(lot));
  }

  status(lot: string) {
    return lotView(this.checkpoint.lot(lot));
  }

  evidence(lot: string) {
    this.checkpoint.lot(lot);
    return this.checkpoint.evidenceFor(lot);
  }

  lots() {
    return this.checkpoint.lots();
  }

  handoff(manifest: unknown, prior?: unknown) {
    const selected = consignment(manifest);
    if (prior === undefined) return makeHandoff(this.checkpoint,selected);
    if (!prior || typeof prior !== 'object') throw new FormatError('handoff', 'prior report must be a JSON object');
    return checkHandoff(this.checkpoint,selected,prior as Handoff);
  }

  dispatchHold(book: DispatchBook, manifest: unknown) {
    return book.hold(this.checkpoint,consignment(manifest));
  }

  dispatchConfirm(book: DispatchBook, manifest: unknown, credentials?: unknown) {
    return book.confirm(this.checkpoint,consignment(manifest),credentials);
  }

  dispatchRelease(book: DispatchBook, name: unknown, lot: unknown) {
    if (typeof name !== 'string' || typeof lot !== 'string') {
      throw new FormatError('identifier', 'release requires a consignment name and a lot ID');
    }
    return book.release(identifier(name,'consignment name'),identifier(lot,'lot'));
  }

  dispatchIssued(book: DispatchBook) {
    return book.issuedView(this.checkpoint);
  }

  dispatchQuota(book: DispatchBook) {
    return book.quotaView(this.checkpoint);
  }

  inspect(words: readonly string[]) {
    return inspectDesk(this.checkpoint,words);
  }

  summary() {
    return {...this.checkpoint.totals(), journalEntries: this.checkpoint.size};
  }
}

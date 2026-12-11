import {readFile, writeFile} from 'node:fs/promises';
import {encodeFixture} from '../wire/fixture.js';
import {pathToFileURL} from 'node:url';
import {IntakeService} from './service.js';
import {encode, type Examination} from '../wire/examination.js';
import {readDesk, mutateDispatch, readDispatch, readReceiptFile, receiveExport} from './files.js';
import {type Receipt} from './receipts.js';

const EXAMPLE_LOT = 'LOT-2026-01';
const DEMO_EVENTS: Examination[] = [
  {action: 'open', lot: EXAMPLE_LOT, crop: 'wheat', grams: 900},
  {action: 'reading', lot: EXAMPLE_LOT, round: 1, metric: 'moisture', basisPoints: 1380},
  {action: 'reading', lot: EXAMPLE_LOT, round: 1, metric: 'foreignMatter', basisPoints: 80},
  {action: 'reading', lot: EXAMPLE_LOT, round: 1, metric: 'damaged', basisPoints: 400},
  {action: 'close', lot: EXAMPLE_LOT, round: 1},
  {action: 'retest', lot: EXAMPLE_LOT, round: 1, reason: '重新取样'},
  {action: 'reading', lot: EXAMPLE_LOT, round: 2, metric: 'moisture', basisPoints: 1220},
  {action: 'reading', lot: EXAMPLE_LOT, round: 2, metric: 'foreignMatter', basisPoints: 50},
  {action: 'reading', lot: EXAMPLE_LOT, round: 2, metric: 'damaged', basisPoints: 300},
  {action: 'close', lot: EXAMPLE_LOT, round: 2},
];

export async function demonstration() {
  const service = new IntakeService();
  const frames = DEMO_EVENTS.map((event, index) => encode(event, 17, index + 1));
  const duplicate = frames[2]!;
  const endOfFile = Buffer.concat([Buffer.from([0x09]), ...frames, duplicate]);
  const chunks: Buffer[] = [];
  for (let i = 0; i < endOfFile.length; i += 23) chunks.push(endOfFile.subarray(i, i + 23));
  const report = await service.ingest(chunks);
  const receipt = service.receipt(EXAMPLE_LOT);
  return {report, summary: service.summary(), lot: service.status(EXAMPLE_LOT), receipt,
          verification: service.verify(receipt)};
}

export async function run(argv: readonly string[]): Promise<unknown> {
  const [action, ledger, identifier, declaration] = argv;
  if (action === 'demo' && argv.length === 1) return demonstration();
  if (action === 'fixture' && ledger && identifier && declaration && argv.length === 4) {
    const {buffer, declaration: header} = encodeFixture(await readFile(ledger,'utf8'), declaration);
    await writeFile(identifier, buffer, {flag:'wx'});
    return header;
  }
  if (action === 'inspect' && ledger && argv.length <= 5) {
    return (await readDesk(ledger)).inspect(argv.slice(2));
  }
  if (action === 'hold' && ledger && identifier && argv.length === 3) {
    const manifest = await readReceiptFile(identifier);
    return mutateDispatch(ledger, (desk, book) => desk.dispatchHold(book, manifest));
  }
  if (action === 'confirm' && ledger && identifier && argv.length <= 4) {
    const manifest = await readReceiptFile(identifier);
    const credentials = declaration ? await readReceiptFile(declaration) : undefined;
    return mutateDispatch(ledger, (desk, book) => desk.dispatchConfirm(book, manifest, credentials));
  }
  if (action === 'release' && ledger && identifier && declaration && argv.length === 4) {
    return mutateDispatch(ledger, (desk, book) => desk.dispatchRelease(book, identifier, declaration));
  }
  if ((action === 'issued' || action === 'quota') && ledger && argv.length === 2) {
    return readDispatch(ledger, (desk, book) => action === 'issued' ? desk.dispatchIssued(book) : desk.dispatchQuota(book));
  }
  if (!ledger || argv.length > (action === 'ingest' || action === 'handoff' ? 4 : 3)) throw new Error('usage: demo | fixture JSONL EXPORT BATCH | inspect LEDGER ACTION | ingest LEDGER EXPORT [DECLARATION] | list LEDGER | status/receipt/evidence LEDGER LOT | verify LEDGER JSON | handoff LEDGER MANIFEST [REPORT] | hold LEDGER MANIFEST | confirm LEDGER MANIFEST [CREDENTIALS] | release LEDGER NAME LOT | issued LEDGER | quota LEDGER');
  if (action === 'ingest' && identifier) return receiveExport(ledger, identifier, declaration);
  const service = await readDesk(ledger);
  if (action === 'handoff' && identifier) {
    return service.handoff(await readReceiptFile(identifier), declaration ? await readReceiptFile(declaration) : undefined);
  }
  if (action === 'list'  && !identifier) return {summary: service.summary(), lots: service.lots()};
  if (!identifier) throw new Error('this command requires a lot ID or receipt path');
  switch (action) {
    case 'status': return service.status(identifier);
    case 'receipt': return service.receipt(identifier);
    case 'evidence': return service.evidence(identifier);
    case 'verify': {
      const raw = await readReceiptFile(identifier);
      if (!raw || typeof raw !== 'object') return {state: 'invalid'};
      return {state: service.verify(raw as Receipt)};
    }
    default: throw new Error('unknown desk command');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).then(value => {
    process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  }).catch((error: unknown) => {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 1;
  });
}

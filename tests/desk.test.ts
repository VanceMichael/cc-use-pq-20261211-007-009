import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {encode, type Examination} from '../src/wire/examination.js';
import {sha256} from '../src/wire/bytes.js';
import {encodeFixture} from '../src/wire/fixture.js';
import {IntakeService} from '../src/desk/service.js';
import {Checkpoint} from '../src/desk/checkpoint.js';
import {readDesk, receiveExport} from '../src/desk/files.js';
import {demonstration, run} from '../src/desk/cli.js';
import {type Handoff} from '../src/desk/handoff.js';

const lot='MAIZE-06';
const opening:Examination={action:'open',lot,crop:'maize',grams:700};

function readings(sample:string,round:number,moisture:number):Examination[] {
  return [
    {action:'reading',lot:sample,round,metric:'moisture',basisPoints:moisture},
    {action:'reading',lot:sample,round,metric:'foreignMatter',basisPoints:150},
    {action:'reading',lot:sample,round,metric:'damaged',basisPoints:500},
    {action:'close',lot:sample,round},
  ];
}

function frames(values:Examination[],start:number,meter=20) {
  return values.map((event,index) => encode(event,meter,start+index));
}

function declaration(bytes:Buffer,lots:string[]=[lot],meters:number[]=[20]) {
  return {batch:'SHIFT-AM',byteLength:bytes.length,contentDigest:sha256(bytes),meters,expectedLots:lots};
}

async function workspace<T>(body:(path:string)=>Promise<T>) {
  const path=await mkdtemp(join(tmpdir(),'grain-desk-'));
  try {
    return await body(path);
  } finally {
    await rm(path,{recursive:true,force:true});
  }
}

test('end-to-end demo qualifies on a retest and checks a live receipt', async () => {
  const result=await demonstration();
  assert.equal(result.summary.lots,1);
  assert.equal(result.summary.qualified,1);
  assert.equal(result.lot.round,2);
  assert.equal(result.report.counts.accepted,10);
  assert.equal(result.report.counts.duplicate,1);
  assert.equal(result.report.counts['wire-fault'],1);
  assert.equal(result.receipt.retestTrail[0]!.round,2);
  assert.deepEqual(result.receipt.retestTrail[0]!.previousFailures,['moisture']);
  assert.equal(result.receipt.decision.serial,10);
  assert.equal(result.verification,'current');
});

test('the declared consignment reports later arrivals without silently admitting excluded meters', async () => {
  const service=new IntakeService();
  const [head]=frames([opening],3);
  const unrelated=encode({...opening,lot:'UNLISTED'},21,1);
  const [reading]=frames(readings(lot,1,1320),13);
  const duplicate=head!;
  const conflict=encode({...opening,grams:710},20,3);
  const bytes=Buffer.concat([head!,unrelated,reading!,duplicate,conflict]);
  const report=await service.ingest([bytes.subarray(0,8),bytes.subarray(8)],declaration(bytes,[lot,'LATE-01']));
  assert.equal(report.counts.accepted,2);
  assert.equal(report.counts.duplicate,1);
  assert.equal(report.counts.conflict,1);
  assert.equal(report.counts['undeclared-meter'],1);
  assert.equal(report.findings[0]!.offset,head!.length);
  const review=report.reconciliation!;
  assert.equal(review.observedLots,1);
  assert.deepEqual(review.missing,['LATE-01']);
  assert.deepEqual(review.unlistedMeters,[21]);
  assert.deepEqual(review.meters[0]!.firstGaps,[[4,12]]);
  assert.equal(review.meters[0]!.conflictingFrames,1);
  assert.equal(review.meters[0]!.duplicateFrames,1);
  assert.throws(() => service.status('UNLISTED'),{code:'not-found'});
  assert.equal(service.status(lot).readings[0]!.sourceSerial,13);
});

test('declare-and-verify is atomic even when good frames were already read', async () => {
  const service=new IntakeService();
  await service.ingest(frames([opening],1));
  const state=service.serialize();
  const bytes=Buffer.concat(frames(readings(lot,1,1300),2));
  await assert.rejects(service.ingest([bytes.subarray(0,-1)],declaration(bytes)),{code:'export-size'});
  assert.equal(service.serialize(),state);
  await assert.rejects(service.ingest([bytes],{...declaration(bytes),contentDigest:'a'.repeat(64)}),{code:'export-digest'});
  assert.equal(service.serialize(),state);
  const report=await service.ingest([bytes],declaration(bytes));
  assert.equal(report.counts.accepted,4);
  assert.equal(service.status(lot).phase,'qualified');
  assert.equal(service.verify(service.receipt(lot)),'current');
});

test('failed intake source replay does not consume a ledger update', async () => {
  const service=new IntakeService();
  const before=service.serialize();
  async function* source() {
    yield frames([opening],1)[0]!;
    throw new Error('synthetic disk read failure');
  }
  await assert.rejects(service.ingest(source()),/synthetic disk read failure/);
  assert.equal(service.serialize(),before);
  assert.equal(service.summary().journalEntries,0);
});

test('receipt stores a stable exam history and recognizes subsequent withdrawal', async () => {
  const service=new IntakeService();
  const first=frames([opening,...readings(lot,1,1500)],1);
  const retest:Examination={action:'retest',lot,round:1,reason:'第二台秤复查后重新采样'};
  await service.ingest([...first,...frames([retest,...readings(lot,2,1350)],6)]);
  const receipt=service.receipt(lot);
  assert.equal(receipt.policy,'desk-2026-A');
  assert.equal(receipt.intake.digest,sha256(first[0]!));
  assert.equal(receipt.readings[0]!.basisPoints,1350);
  assert.equal(receipt.retestTrail[0]!.request.serial,6);
  assert.equal(receipt.retestTrail[0]!.previousDecision.serial,5);
  const copy=Object.fromEntries(Object.entries(receipt).reverse()) as typeof receipt;
  assert.equal(service.verify(copy),'current');
  assert.equal(service.verify({...copy,grams:701}),'invalid');
  assert.equal(new IntakeService().verify(receipt),'unknown');
  const withdrawal:Examination={action:'void',lot,round:2,reason:'外袋破裂'};
  await service.ingest(frames([withdrawal],11));
  assert.equal(service.verify(receipt),'withdrawn');
  assert.throws(() => service.receipt(lot),{code:'no-receipt'});
  assert.equal(service.status(lot).voidReason,'外袋破裂');
  assert.equal(service.evidence(lot).at(-1)!.result.state,'accepted');
});

test('hand-off marks cleared, waiting, failed, missing and withdrawn separately', async () => {
  const service=new IntakeService();
  const ready='PASS-06';
  const fail='FAIL-06';
  const pending='PENDING-06';
  const events:Examination[]=[
    {...opening,lot:ready},...readings(ready,1,1300),
    {...opening,lot:fail},...readings(fail,1,1510),
    {...opening,lot:pending},
  ];
  await service.ingest(frames(events,1));
  const manifest={name:'DELIVERY-01',lots:[ready,pending,fail,'OUT-06'],includeReceipts:true};
  const original=service.handoff(manifest) as Handoff;
  assert.equal(original.qualified,1);
  assert.deepEqual(original.cleared.map(x => x.lot),[ready]);
  assert.deepEqual(original.holds.map(x => x.reason),['unclosed','failed','unknown-lot']);
  assert.equal(original.receipts?.[0]?.digest,original.cleared[0]!.digest);
  await service.ingest(frames([{action:'void',lot:ready,round:1,reason:'封签脱落'},...readings(pending,1,1390)],12));
  const changed=service.handoff(manifest,original) as {changes:{added:string[];removed:{lot:string;reason:string}[]};current:Handoff};
  assert.deepEqual(changed.changes.added,[pending]);
  assert.deepEqual(changed.changes.removed,[{lot:ready,reason:'withdrawn'}]);
  assert.equal(changed.current.qualified,1);
  assert.notEqual(changed.current.deskDigest,original.deskDigest);
  const lightweight=service.handoff({...manifest,includeReceipts:false}) as Handoff;
  assert.equal(lightweight.receipts,undefined);
  assert.equal(lightweight.cleared[0]!.digest,changed.current.cleared[0]!.digest);
});

test('persistent reload retains rejected identity as well as accepted samples', async () => {
  await workspace(async path => {
    const ledger=join(path,'state.json');
    const pack=join(path,'meter.bin');
    const invalid:Examination={action:'reading',lot,round:1,metric:'moisture',basisPoints:50};
    await writeFile(pack,Buffer.concat(frames([invalid,opening],1)));
    const batch=await receiveExport(ledger,pack);
    assert.equal(batch.report.counts.rejected,1);
    assert.equal(batch.report.counts.accepted,1);
    const saved=await readDesk(ledger);
    assert.equal(saved.status(lot).phase,'collecting');
    const reread=await receiveExport(ledger,pack);
    assert.equal(reread.report.counts.duplicate,2);
    assert.equal(reread.report.counts.accepted,0);
    assert.equal(reread.summary.journalEntries,4);
    assert.equal(reread.summary.rejectedSerials,1);
    assert.equal(Checkpoint.parse(await readFile(ledger,'utf8')).size,4);
  });
});

test('interrupted file read and busy writer leave the previous bytes unchanged', async () => {
  await workspace(async path => {
    const ledger=join(path,'state.json');
    const exportPath=join(path,'meter.bin');
    await writeFile(exportPath,Buffer.concat(frames([opening],1)));
    await receiveExport(ledger,exportPath);
    const old=await readFile(ledger,'utf8');
    await writeFile(ledger+'.lock','operator-1');
    await assert.rejects(receiveExport(ledger,exportPath),{code:'busy'});
    assert.equal(await readFile(ledger,'utf8'),old);
    await rm(ledger+'.lock');
    await assert.rejects(receiveExport(ledger,join(path,'not-there.bin')),{code:'ENOENT'});
    assert.equal(await readFile(ledger,'utf8'),old);
    await assert.rejects(readFile(ledger+'.lock'),{code:'ENOENT'});
  });
});

test('stored damage is visible and a failed replay cannot open an empty replacement ledger', async () => {
  const service=new IntakeService();
  await service.ingest(frames([opening],1));
  const raw=JSON.parse(service.serialize());
  raw.body.entries[0].result.state='rejected';
  assert.throws(() => Checkpoint.parse(JSON.stringify(raw)),{code:'journal-digest'});
  raw.digest=sha256(JSON.stringify(raw.body));
  assert.throws(() => Checkpoint.parse(JSON.stringify(raw)),{code:'journal-replay'});
  assert.throws(() => Checkpoint.parse('unclosed'),{code:'journal-json'});
  assert.throws(() => Checkpoint.parse('{"body":{"version":99}}'),{code:'journal-version'});
});

test('command boundary builds a fixture, ingests it and returns reloadable evidence', async () => {
  await workspace(async path => {
    const lines=join(path,'events.jsonl');
    const ledger=join(path,'state.json');
    const exportPath=join(path,'shift.bin');
    const paper=join(path,'declaration.json');
    const events=[opening,...readings(lot,1,1389)];
    const input=events.map((event,index) => JSON.stringify({meter:20,serial:index+1,...event})).join('\n');
    await writeFile(lines,input);
    const result=await run(['fixture',lines,exportPath,'SHIFT-AM']);
    assert.deepEqual(result,encodeFixture(input,'SHIFT-AM').declaration);
    await writeFile(paper,JSON.stringify(result));
    await run(['ingest',ledger,exportPath,paper]);
    const view=await run(['status',ledger,lot]);
    assert.deepEqual(view,(await readDesk(ledger)).status(lot));
    const receipt=join(path,'receipt.json');
    await writeFile(receipt,JSON.stringify(await run(['receipt',ledger,lot])));
    assert.deepEqual(await run(['verify',ledger,receipt]),{state:'current'});
    const serial=await run(['inspect',ledger,'serial','20','5']);
    assert.ok(serial && typeof serial==='object' && 'digest' in serial);
    await assert.rejects(run(['fixture',lines,exportPath,'SHIFT-AM']),{code:'EEXIST'});
  });
});

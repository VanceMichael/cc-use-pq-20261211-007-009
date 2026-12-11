import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {encode, type Examination} from '../src/wire/examination.js';
import {sha256} from '../src/wire/bytes.js';
import {IntakeService} from '../src/desk/service.js';
import {DispatchBook} from '../src/desk/dispatch.js';
import {readDesk} from '../src/desk/files.js';
import {run} from '../src/desk/cli.js';

function readings(sample:string,round:number,moisture:number):Examination[] {
  return [
    {action:'reading',lot:sample,round,metric:'moisture',basisPoints:moisture},
    {action:'reading',lot:sample,round,metric:'foreignMatter',basisPoints:150},
    {action:'reading',lot:sample,round,metric:'damaged',basisPoints:500},
    {action:'close',lot:sample,round},
  ];
}

function qualified(id:string,moisture:number,retest=false):Examination[] {
  const open:Examination={action:'open',lot:id,crop:'maize',grams:700};
  if (!retest) return [open,...readings(id,1,moisture)];
  return [open,...readings(id,1,1600),{action:'retest',lot:id,round:1,reason:'重新取样'},...readings(id,2,moisture)];
}

function frames(values:Examination[],start:number,meter=20) {
  return values.map((event,index) => encode(event,meter,start+index));
}

function manifest(name:string,lots:string[]) {
  return {name,lots,includeReceipts:false};
}

async function workspace<T>(body:(path:string)=>Promise<T>) {
  const path=await mkdtemp(join(tmpdir(),'grain-dispatch-'));
  try {
    return await body(path);
  } finally {
    await rm(path,{recursive:true,force:true});
  }
}

test('hold stages qualified lots and confirm issues receipts within the manifest capacity', async () => {
  const service=new IntakeService();
  await service.ingest(frames([...qualified('LOT-A',1300),...qualified('LOT-B',1310),...qualified('LOT-C',1320)],1));
  const book=new DispatchBook();
  const staged=service.dispatchHold(book,manifest('SHIP-01',['LOT-A','LOT-B']));
  assert.equal(staged.state,'held');
  assert.deepEqual(staged.held,['LOT-A','LOT-B']);
  assert.equal(staged.capacity,2);
  assert.equal(staged.remaining,0);
  const extra=service.dispatchHold(book,manifest('SHIP-01',['LOT-A','LOT-B','LOT-C']));
  assert.deepEqual(extra.alreadyHeld,['LOT-A','LOT-B']);
  assert.deepEqual(extra.rejected,[{lot:'LOT-C',reason:'over-capacity'}]);
  const confirmed=service.dispatchConfirm(book,manifest('SHIP-01',['LOT-A','LOT-B']));
  assert.equal(confirmed.state,'confirmed');
  assert.equal(confirmed.issued.length,2);
  assert.equal(confirmed.issued[0]!.sequence,1);
  assert.equal(confirmed.issued[1]!.sequence,2);
  assert.equal(confirmed.issued[0]!.receipt.lot,'LOT-A');
  assert.equal(confirmed.issued[0]!.digest,confirmed.issued[0]!.receipt.digest);
  assert.match(confirmed.issued[0]!.deskDigest,/^[a-f0-9]{64}$/);
  assert.equal(confirmed.remaining,0);
  const again=service.dispatchConfirm(book,manifest('SHIP-01',['LOT-A','LOT-B']));
  assert.equal(again.state,'confirmed');
  assert.deepEqual(again.alreadyIssued,['LOT-A','LOT-B']);
  assert.equal(again.issued.length,0);
  const restored=DispatchBook.parse(book.serialize());
  const issued=service.dispatchIssued(restored);
  assert.equal(issued.issuances.length,2);
  assert.equal(issued.issuances[0]!.state,'active');
  assert.equal(issued.issuances[0]!.receiptState,'current');
  const quota=service.dispatchQuota(restored);
  assert.equal(quota.consignments[0]!.remaining,0);
  assert.equal(quota.consignments[0]!.confirmed,2);
  const raw=JSON.parse(book.serialize());
  raw.body.issuances[0].lot='LOT-Z';
  assert.throws(() => DispatchBook.parse(JSON.stringify(raw)),{code:'book-digest'});
});

test('lots that are not ready stay pending and confirm later within the quota', async () => {
  const service=new IntakeService();
  await service.ingest(frames([...qualified('LOT-A',1300),{action:'open',lot:'LOT-B',crop:'maize',grams:700}],1));
  const book=new DispatchBook();
  const first=service.dispatchConfirm(book,manifest('SHIP-02',['LOT-A','LOT-B']));
  assert.equal(first.state,'confirmed');
  assert.deepEqual(first.issued.map(entry => entry.lot),['LOT-A']);
  assert.deepEqual(first.pending.map(entry => entry.lot),['LOT-B']);
  assert.equal(first.pending[0]!.reason,'unclosed');
  await service.ingest(frames(readings('LOT-B',1,1300),50));
  const second=service.dispatchConfirm(book,manifest('SHIP-02',['LOT-A','LOT-B']));
  assert.equal(second.state,'confirmed');
  assert.deepEqual(second.alreadyIssued,['LOT-A']);
  assert.deepEqual(second.issued.map(entry => entry.lot),['LOT-B']);
  assert.equal(service.dispatchQuota(book).consignments[0]!.remaining,0);
});

test('withdrawal releases only held positions while confirmed handoffs keep their evidence', async () => {
  const service=new IntakeService();
  await service.ingest(frames([...qualified('LOT-A',1300),...qualified('LOT-B',1310),
                              ...qualified('LOT-C',1320),...qualified('LOT-D',1330)],1));
  const book=new DispatchBook();
  service.dispatchHold(book,manifest('SHIP-01',['LOT-A','LOT-B']));
  service.dispatchConfirm(book,manifest('SHIP-02',['LOT-D']));
  await service.ingest(frames([
    {action:'void',lot:'LOT-A',round:1,reason:'封签脱落'},
    {action:'void',lot:'LOT-D',round:1,reason:'外袋破裂'},
  ],100));
  const staged=service.dispatchHold(book,manifest('SHIP-01',['LOT-B','LOT-C']));
  assert.deepEqual(staged.released,[{consignment:'SHIP-01',lot:'LOT-A',reason:'withdrawn'}]);
  assert.deepEqual(staged.alreadyHeld,['LOT-B']);
  assert.deepEqual(staged.held,['LOT-C']);
  assert.equal(staged.remaining,0);
  const quota=service.dispatchQuota(book);
  const ship2=quota.consignments.find(entry => entry.name==='SHIP-02')!;
  assert.equal(ship2.remaining,0);
  assert.deepEqual(ship2.positions[0],{lot:'LOT-D',state:'confirmed',digest:ship2.positions[0]!.digest,
                                       round:1,sequence:1,receiptState:'withdrawn'});
  const issued=service.dispatchIssued(book);
  assert.equal(issued.issuances.length,1);
  assert.equal(issued.issuances[0]!.lot,'LOT-D');
  assert.equal(issued.issuances[0]!.state,'active');
  assert.equal(issued.issuances[0]!.receiptState,'withdrawn');
  assert.equal(issued.issuances[0]!.receipt.lot,'LOT-D');
  assert.equal(service.verify(issued.issuances[0]!.receipt),'withdrawn');
  const confirmed=service.dispatchConfirm(book,manifest('SHIP-01',['LOT-B','LOT-C']));
  assert.equal(confirmed.state,'confirmed');
  assert.equal(confirmed.issued.length,2);
});

test('only one crew confirms a shared credential and the loser sees conflicts and confirmable slots', async () => {
  const service=new IntakeService();
  await service.ingest(frames([...qualified('LOT-A',1300),...qualified('LOT-B',1310),
                              ...qualified('LOT-C',1320),...qualified('LOT-D',1330)],1));
  const book=new DispatchBook();
  service.dispatchHold(book,manifest('CREW-1',['LOT-A','LOT-B']));
  service.dispatchHold(book,manifest('CREW-2',['LOT-A','LOT-C']));
  const first=service.dispatchConfirm(book,manifest('CREW-1',['LOT-A','LOT-B']));
  assert.equal(first.state,'confirmed');
  const second=service.dispatchConfirm(book,manifest('CREW-2',['LOT-A','LOT-C']));
  assert.equal(second.state,'conflict');
  assert.deepEqual(second.conflicts,[{lot:'LOT-A',reason:'receipt-issued',detail:'CREW-1'}]);
  assert.deepEqual(second.confirmable,['LOT-C']);
  const quota=service.dispatchQuota(book);
  const crew2=quota.consignments.find(entry => entry.name==='CREW-2')!;
  assert.equal(crew2.confirmed,0);
  const heldA=crew2.positions.find(entry => entry.lot==='LOT-A')!;
  assert.equal(heldA.state,'held');
  if (heldA.state==='held') assert.equal(heldA.validity,'issued-elsewhere');
  const released=service.dispatchRelease(book,'CREW-2','LOT-A');
  assert.equal(released.released,'held');
  const restaged=service.dispatchHold(book,manifest('CREW-2',['LOT-A','LOT-C','LOT-D']));
  assert.deepEqual(restaged.rejected,[{lot:'LOT-A',reason:'issued-elsewhere'}]);
  assert.deepEqual(restaged.held,['LOT-D']);
  const retried=service.dispatchConfirm(book,manifest('CREW-2',['LOT-C','LOT-D']));
  assert.equal(retried.state,'confirmed');
  assert.equal(retried.issued.length,2);
  const active=service.dispatchIssued(book).issuances.filter(entry => entry.state==='active');
  assert.equal(new Set(active.map(entry => entry.digest)).size,active.length);
  assert.equal(service.verify(service.receipt('LOT-A')),'current');
});

test('retested samples must present a readable complete credential before confirmation', async () => {
  const service=new IntakeService();
  await service.ingest(frames([...qualified('LOT-R',1300,true),...qualified('LOT-P',1300)],1));
  const book=new DispatchBook();
  const selected=manifest('SHIP-09',['LOT-R','LOT-P']);
  const missing=service.dispatchConfirm(book,selected);
  assert.equal(missing.state,'conflict');
  assert.deepEqual(missing.conflicts,[{lot:'LOT-R',reason:'credential-missing'}]);
  assert.deepEqual(missing.confirmable,['LOT-P']);
  const receipt=service.receipt('LOT-R');
  const garbled={...receipt,grams:receipt.grams+1};
  const unreadable=service.dispatchConfirm(book,selected,[garbled]);
  assert.deepEqual(unreadable.conflicts,[{lot:'LOT-R',reason:'credential-unreadable'}]);
  const elsewhere=new IntakeService();
  await elsewhere.ingest(frames(qualified('LOT-R',1320,true),1));
  const stale=service.dispatchConfirm(book,selected,{receipts:[elsewhere.receipt('LOT-R')]});
  assert.deepEqual(stale.conflicts,[{lot:'LOT-R',reason:'credential-mismatch'}]);
  const confirmed=service.dispatchConfirm(book,selected,[receipt]);
  assert.equal(confirmed.state,'confirmed');
  assert.equal(confirmed.issued.length,2);
  assert.equal(confirmed.issued[0]!.receipt.retestTrail.length,1);
  assert.throws(() => service.dispatchConfirm(book,selected,'not-json'),{code:'credentials'});
});

test('releasing a confirmed position keeps the issued document and frees the quota', async () => {
  const service=new IntakeService();
  await service.ingest(frames([...qualified('LOT-A',1300),...qualified('LOT-B',1310)],1));
  const book=new DispatchBook();
  service.dispatchConfirm(book,manifest('SHIP-05',['LOT-A']));
  await service.ingest(frames([{action:'void',lot:'LOT-A',round:1,reason:'外袋破裂'}],50));
  assert.equal(service.dispatchQuota(book).consignments[0]!.remaining,0);
  const released=service.dispatchRelease(book,'SHIP-05','LOT-A');
  assert.equal(released.released,'confirmed');
  assert.equal(service.dispatchQuota(book).consignments[0]!.remaining,1);
  const issued=service.dispatchIssued(book);
  assert.equal(issued.issuances[0]!.state,'revoked');
  assert.equal(issued.issuances[0]!.receiptState,'withdrawn');
  const confirmed=service.dispatchConfirm(book,manifest('SHIP-05',['LOT-B']));
  assert.equal(confirmed.state,'confirmed');
  assert.throws(() => service.dispatchRelease(book,'SHIP-05','LOT-A'),{code:'not-held'});
  assert.throws(() => service.dispatchRelease(book,'SHIP-99','LOT-B'),{code:'not-found'});
});

test('stored dispatch books are replay-checked for capacity and credential conflicts', async () => {
  const service=new IntakeService();
  await service.ingest(frames([...qualified('LOT-A',1300),...qualified('LOT-B',1310)],1));
  const book=new DispatchBook();
  service.dispatchConfirm(book,manifest('SHIP-1',['LOT-A']));
  service.dispatchConfirm(book,manifest('SHIP-2',['LOT-B']));
  const raw=JSON.parse(book.serialize());
  const clone=JSON.parse(JSON.stringify(raw));
  clone.body.issuances.push({...clone.body.issuances[0],sequence:3,consignment:'SHIP-2'});
  clone.body.sequence=3;
  clone.digest=sha256(JSON.stringify(clone.body));
  assert.throws(() => DispatchBook.parse(JSON.stringify(clone)),{code:'book-replay'});
  const oversized=JSON.parse(JSON.stringify(raw));
  oversized.body.consignments[0].holds.push({lot:'LOT-B',digest:'a'.repeat(64),round:1,decisionSerial:5});
  oversized.digest=sha256(JSON.stringify(oversized.body));
  assert.throws(() => DispatchBook.parse(JSON.stringify(oversized)),{code:'book-replay'});
  assert.throws(() => DispatchBook.parse('{"body":{"version":2}}'),{code:'book-version'});
  assert.throws(() => DispatchBook.parse('broken'),{code:'book-json'});
});

test('dispatch commands work through the CLI with a persisted book file', async () => {
  await workspace(async path => {
    const lines=join(path,'events.jsonl');
    const ledger=join(path,'state.json');
    const exportPath=join(path,'shift.bin');
    const events=[...qualified('LOT-A',1300),...qualified('LOT-R',1300,true)];
    await writeFile(lines,events.map((event,index) => JSON.stringify({meter:20,serial:index+1,...event})).join('\n'));
    const declaration=await run(['fixture',lines,exportPath,'SHIFT-AM']);
    const paper=join(path,'declaration.json');
    await writeFile(paper,JSON.stringify(declaration));
    await run(['ingest',ledger,exportPath,paper]);
    const manifestPath=join(path,'manifest.json');
    await writeFile(manifestPath,JSON.stringify({name:'SHIP-CLI',lots:['LOT-A','LOT-R'],includeReceipts:false}));
    const staged=await run(['hold',ledger,manifestPath]) as {held:string[]};
    assert.deepEqual(staged.held,['LOT-A','LOT-R']);
    const blocked=await run(['confirm',ledger,manifestPath]) as {state:string;conflicts:unknown[]};
    assert.equal(blocked.state,'conflict');
    assert.equal(blocked.conflicts.length,1);
    const credentialsPath=join(path,'credentials.json');
    await writeFile(credentialsPath,JSON.stringify([(await readDesk(ledger)).receipt('LOT-R')]));
    const confirmed=await run(['confirm',ledger,manifestPath,credentialsPath]) as {state:string;issued:{lot:string}[]};
    assert.equal(confirmed.state,'confirmed');
    assert.equal(confirmed.issued.length,2);
    const issued=await run(['issued',ledger]) as {issuances:{state:string;receiptState:string}[]};
    assert.equal(issued.issuances.length,2);
    assert.equal(issued.issuances[0]!.state,'active');
    assert.equal(issued.issuances[0]!.receiptState,'current');
    const quota=await run(['quota',ledger]) as {consignments:{remaining:number}[]};
    assert.equal(quota.consignments[0]!.remaining,0);
    const bookRaw=JSON.parse(await readFile(ledger+'.book','utf8'));
    assert.equal(bookRaw.body.version,1);
    assert.equal(bookRaw.body.issuances.length,2);
    await writeFile(ledger+'.lock','operator-2');
    await assert.rejects(run(['hold',ledger,manifestPath]),{code:'busy'});
    await rm(ledger+'.lock');
    const drop=await run(['release',ledger,'SHIP-CLI','LOT-A']) as {released:string};
    assert.equal(drop.released,'confirmed');
    const after=await run(['quota',ledger]) as {consignments:{remaining:number}[]};
    assert.equal(after.consignments[0]!.remaining,1);
  });
});

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Registry, lotView} from '../src/lab/registry.js';
import {activeRound, lotPhase, nextExpected} from '../src/lab/lots.js';
import {determineVerdict, minimumMass, missingMetrics} from '../src/lab/rules.js';
import {compareRounds, inspectBoundary, roundHistory} from '../src/lab/inspection.js';
import {FrameReader} from '../src/wire/frame.js';
import {encode,decode,type Examination} from '../src/wire/examination.js';

const LOT='W-15';
const open: Examination={action:'open',lot:LOT,crop:'wheat',grams:600};

function record(event:Examination, serial:number, meter=8) {
  const item=new FrameReader().push(encode(event,meter,serial))[0]!;
  assert.ok('frame' in item);
  return decode(item.frame);
}

function reading(metric:'moisture'|'foreignMatter'|'damaged', basisPoints:number, round=1): Examination {
  return {action:'reading',lot:LOT,round,metric,basisPoints};
}

function evaluate(registry:Registry, word:number, serial:number, round:number) {
  const inputs = [reading('moisture',word,round),reading('foreignMatter',100,round),reading('damaged',800,round),
                  {action:'close',lot:LOT,round} as const];
  for (const [offset,event] of inputs.entries()) {
    assert.equal(registry.admit(record(event,serial+offset)).state,'accepted');
  }
}

test('fictional crop policies apply inclusive integer boundaries', () => {
  assert.equal(minimumMass('wheat'),450);
  assert.equal(minimumMass('rice'),400);
  assert.equal(minimumMass('maize'),500);
  assert.deepEqual(missingMetrics({moisture:0,damaged:0}),['foreignMatter']);
  assert.equal(determineVerdict('wheat',{moisture:1250,foreignMatter:100,damaged:800}).qualified,true);
  assert.deepEqual(determineVerdict('wheat',{moisture:1251,foreignMatter:101,damaged:800}).failed,
                   ['moisture','foreignMatter']);
  assert.equal(determineVerdict('rice',{moisture:1450,foreignMatter:100,damaged:450}).qualified,true);
  assert.equal(determineVerdict('maize',{moisture:1400,foreignMatter:150,damaged:500}).qualified,true);
});

test('first intake pins a permanent sample ID and its instrument', () => {
  const registry=new Registry();
  assert.deepEqual(registry.admit(record(open,1)),{state:'accepted',lot:LOT});
  const same=registry.admit(record(open,2,9));
  assert.equal(same.state,'rejected');
  assert.ok('code' in same);
  assert.equal(same.code,'lot-exists');
  const stray=registry.admit(record(reading('moisture',1000),3,9));
  assert.ok('code' in stray);
  assert.equal(stray.code,'wrong-meter');
  assert.equal(registry.lot(LOT).intake.meter,8);
  assert.deepEqual(registry.lot(LOT).history[0]!.readings,{});
});

test('rejected frames have stable replay identity even after a business state change', () => {
  const registry=new Registry();
  const early=record(reading('foreignMatter',25),1);
  const rejected=registry.admit(early);
  assert.ok('code' in rejected);
  assert.equal(rejected.code,'not-found');
  assert.equal(registry.admit(record(open,2)).state,'accepted');
  assert.deepEqual(registry.admit(early),{state:'duplicate',lot:LOT,original:'rejected'});
  assert.equal(registry.admit(record(reading('foreignMatter',26),1)).state,'conflict');
  assert.equal(registry.serial(8,1)?.outcome.state,'rejected');
  assert.deepEqual(activeRound(registry.lot(LOT)).readings,{});
  assert.equal(registry.admit(record(reading('foreignMatter',25),3)).state,'accepted');
});

test('a failed close does not freeze the round and zero readings count', () => {
  const registry=new Registry();
  registry.admit(record(open,1));
  const close:Examination={action:'close',lot:LOT,round:1};
  const early=registry.admit(record(close,2));
  assert.ok('code' in early);
  assert.equal(early.code,'missing-values');
  assert.deepEqual(nextExpected(registry.lot(LOT)),['moisture','foreignMatter','damaged','void']);
  registry.admit(record(reading('moisture',0),3));
  const twice=registry.admit(record(reading('moisture',1300),4));
  assert.ok('code' in twice);
  assert.equal(twice.code,'already-measured');
  registry.admit(record(reading('foreignMatter',0),5));
  registry.admit(record(reading('damaged',0),6));
  assert.deepEqual(nextExpected(registry.lot(LOT)),['close','void']);
  assert.deepEqual(registry.admit(record(close,2)),{state:'duplicate',lot:LOT,original:'rejected'});
  assert.equal(registry.admit(record(close,7)).state,'accepted');
  assert.equal(lotPhase(registry.lot(LOT)),'qualified');
  assert.equal(lotView(registry.lot(LOT)).readings[0]!.basisPoints,0);
});

test('retest starts a fresh round only after failure and must name current round', () => {
  const registry=new Registry();
  registry.admit(record(open,1));
  const retest:Examination={action:'retest',lot:LOT,round:1,reason:'重新取样'};
  const premature=registry.admit(record(retest,2));
  assert.ok('code' in premature);
  assert.equal(premature.code,'retest-not-allowed');
  evaluate(registry,1300,3,1);
  assert.equal(lotPhase(registry.lot(LOT)),'failed');
  assert.equal(registry.admit(record(retest,7)).state,'accepted');
  assert.equal(lotPhase(registry.lot(LOT)),'collecting');
  assert.equal(activeRound(registry.lot(LOT)).retest?.previousRound,1);
  const old=registry.admit(record(reading('damaged',10),8));
  assert.ok('code' in old);
  assert.equal(old.code,'outdated-round');
  assert.deepEqual(activeRound(registry.lot(LOT)).readings,{});
  evaluate(registry,1200,9,2);
  assert.equal(lotPhase(registry.lot(LOT)),'qualified');
  assert.equal(roundHistory(registry.lot(LOT)).rounds[0]!.state,'failed');
  assert.equal(roundHistory(registry.lot(LOT)).rounds[1]!.retest?.reason,'重新取样');
});

test('round capacity, withdrawal and inspector results follow retained evidence', () => {
  const registry=new Registry();
  registry.admit(record(open,1));
  let serial=2;
  for (let n=1;n<=4;n++) {
    evaluate(registry,1251,serial,n);
    serial+=4;
    if (n<4) {
      assert.equal(registry.admit(record({action:'retest',lot:LOT,round:n,reason:'复验'},serial++)).state,'accepted');
    }
  }
  assert.deepEqual(nextExpected(registry.lot(LOT)),['void']);
  const extra = registry.admit(record({action:'retest',lot:LOT,round:4,reason:'额外复验'},serial++));
  assert.ok('code' in extra);
  assert.equal(extra.code,'retest-limit');
  const boundary=inspectBoundary(registry.lot(LOT),1);
  assert.equal(boundary.nearLimit[0]!.availableMargin,-1);
  assert.equal(boundary.nearLimit[0]!.evidence.meter,8);
  assert.equal(boundary.round,4);
  const before=registry.lot(LOT);
  assert.equal(registry.admit(record({action:'void',lot:LOT,round:4,reason:'箱体破损'},serial++)).state,'accepted');
  const after=registry.lot(LOT);
  assert.deepEqual(compareRounds(before,after).differences,[]);
  assert.equal(roundHistory(after).withdrawal?.reason,'箱体破损');
  assert.deepEqual(nextExpected(after),[]);
  const late=registry.admit(record(reading('moisture',3,4),serial));
  assert.ok('code' in late);
  assert.equal(late.code,'voided');
});

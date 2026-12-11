import assert from 'node:assert/strict';
import {test} from 'node:test';
import {crc32, Reader, Writer, sha256} from '../src/wire/bytes.js';
import {FrameReader, type FrameItem, frameBytes, HEADER_BYTES, MAX_PAYLOAD} from '../src/wire/frame.js';
import {decode, encode, type Examination} from '../src/wire/examination.js';
import {ExportVerification, validateDeclaration} from '../src/wire/export.js';
import {encodeFixture} from '../src/wire/fixture.js';

const opening: Examination = {action:'open',lot:'W-07',crop:'wheat',grams:600};
const frame = encode(opening,8,23);

function scan(...chunks: Buffer[]): FrameItem[] {
  const reader = new FrameReader();
  return [...chunks.flatMap(chunk => reader.push(chunk)), ...reader.finish()];
}

function one(buffer: Buffer) {
  const result = scan(buffer);
  assert.equal(result.length,1);
  const value = result[0]!;
  assert.ok('frame' in value);
  return value.frame;
}

test('field widths are unsigned, network order and bounded by the payload', () => {
  const data = new Writer().u8(254).u16(32768).u32(4294967295).text('粮').build();
  const reader = new Reader(data);
  assert.equal(data.toString('hex'),'fe8000ffffffff03e7b2ae');
  assert.equal(reader.u8(),254);
  assert.equal(reader.u16(),32768);
  assert.equal(reader.u32(),4294967295);
  assert.equal(reader.text(),'粮');
  reader.end();
  assert.throws(() => reader.u8(),{code:'short-value'});
});

test('writer rejects invalid lengths and CRC matches the published check vector', () => {
  assert.throws(() => new Writer().u8(256),{code:'range'});
  assert.throws(() => new Writer().u16(-1),{code:'range'});
  assert.throws(() => new Writer().u32(1.5),{code:'range'});
  assert.throws(() => new Writer().text('粮'.repeat(86)),{code:'range'});
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(crc32(Buffer.alloc(0)),0);
});

test('text keeps BOM as data and rejects malformed Unicode byte boundaries', () => {
  const data = new Writer().text('\\ufeff粮').build();
  assert.equal(new Reader(data).text(),'\\ufeff粮');
  assert.throws(() => new Reader(Buffer.from([1,0xff])).text(),{code:'utf8'});
  assert.throws(() => new Reader(Buffer.from([3,0xe7])).text(),{code:'short-value'});
  assert.throws(() => new Reader(Buffer.from([0,99])).end(),{code:'trailing-value'});
});

test('decoder accepts any delivery split without offset or evidence changes', () => {
  const second = encode({action:'close',lot:'W-07',round:1},8,24);
  const input = Buffer.concat([Buffer.from('ab'),frame,second]);
  const expected = scan(input);
  assert.equal(expected.length,3);
  for (let i=0;i<=input.length;i++) {
    assert.deepEqual(scan(input.subarray(0,i),input.subarray(i)),expected);
  }
  assert.deepEqual(scan(...[...input].map(v => Buffer.from([v]))),expected);
  assert.deepEqual(expected[0],{fault:{kind:'unframed',offset:0,bytes:2}});
  const secondItem = expected[2]!;
  assert.ok('frame' in secondItem);
  assert.equal(secondItem.frame.offset,2+frame.length);
  assert.equal(decode(secondItem.frame).digest,sha256(second));
});

test('discarded bytes and partial terminal magic have distinct meaning', () => {
  const eof = scan(Buffer.from('RANDOMGL'));
  assert.deepEqual(eof,[
    {fault:{kind:'unframed',offset:0,bytes:6}},
    {fault:{kind:'incomplete',offset:6,bytes:2}},
  ]);
  assert.deepEqual(scan(frame.subarray(0,12)),[{fault:{kind:'incomplete',offset:0,bytes:12}}]);
  assert.deepEqual(scan(frame.subarray(0,-1)),[{fault:{kind:'incomplete',offset:0,bytes:frame.length-1}}]);
  const reader=new FrameReader();
  assert.deepEqual(reader.finish(),[]);
  assert.deepEqual(reader.finish(),[]);
  assert.throws(() => reader.push(frame),{code:'stream-closed'});
});

test('a corrupt individual fixture cannot discard following good frames', () => {
  const bad=Buffer.from(frame);
  bad[bad.length-1] = bad[bad.length-1]! ^ 1;
  const data=scan(bad,frame);
  assert.deepEqual(data[0],{fault:{kind:'checksum',offset:0,bytes:1}});
  assert.deepEqual(data[1],{fault:{kind:'unframed',offset:1,bytes:bad.length-1}});
  const valid=data[2]!;
  assert.ok('frame' in valid);
  assert.equal(valid.frame.offset,bad.length);
  assert.deepEqual(decode(valid.frame).event,opening);
});

test('reader caps frame length and preserves the next sync boundary', () => {
  const bad=Buffer.from(frame.subarray(0,HEADER_BYTES));
  bad.writeUInt32BE(MAX_PAYLOAD+1,14);
  const noise=Buffer.alloc(10000,0x65);
  const data=scan(noise,bad,frame);
  assert.deepEqual(data[0],{fault:{kind:'unframed',offset:0,bytes:noise.length}});
  assert.deepEqual(data[1],{fault:{kind:'size',offset:noise.length,bytes:1}});
  const last = data.at(-1)!;
  assert.ok('frame' in last);
  assert.equal(last.frame.offset,noise.length+bad.length);
  assert.throws(() => frameBytes({version:1,kind:1,meter:1,serial:1,payload:Buffer.alloc(MAX_PAYLOAD+1)}),{code:'size'});
});

test('every declared event encodes and decodes without losing its source digest', () => {
  const events: Examination[] = [
    opening,
    {action:'reading',lot:'W-07',round:2,metric:'foreignMatter',basisPoints:0},
    {action:'close',lot:'W-07',round:2},
    {action:'retest',lot:'W-07',round:2,reason:'仪器待比对'},
    {action:'void',lot:'W-07',round:3,reason:'样本搬运受损'},
  ];
  for(const [index,event] of events.entries()) {
    const bytes=encode(event,99,index+11);
    assert.deepEqual(decode(one(bytes)),{meter:99,serial:index+11,event,digest:sha256(bytes)});
  }
  assert.throws(() => encode(opening,0,1),{code:'origin'});
  assert.throws(() => encode({...opening,lot:'a/b'} as Examination,1,1),{code:'identifier'});
  assert.throws(() => encode({action:'close',lot:'W-07',round:0},1,1),{code:'round'});
  assert.throws(() => encode({action:'void',lot:'W-07',round:1,reason:'a\nb'},1,1),{code:'note'});
});

test('CRC-valid frames can still fail protocol or business field decoding', () => {
  const envelope=one(frame);
  assert.throws(() => decode({...envelope,version:2}),{code:'version'});
  assert.throws(() => decode({...envelope,kind:99}),{code:'event-type'});
  assert.throws(() => decode({...envelope,serial:0}),{code:'origin'});
  const badTag=new Writer().text('W-07').u8(5).u32(600).build();
  assert.throws(() => decode({...envelope,payload:badTag}),{code:'option'});
  const badMass=new Writer().text('W-07').u8(0).u32(1).build();
  assert.throws(() => decode({...envelope,payload:badMass}),{code:'mass'});
  const extra=Buffer.concat([envelope.payload,Buffer.from('x')]);
  assert.throws(() => decode({...envelope,payload:extra}),{code:'trailing-value'});
});

test('manifest accepts closed sets and verifies the streamed original bytes', () => {
  const source=validateDeclaration({batch:'A-07',byteLength:frame.length,contentDigest:sha256(frame),
                                    meters:[11,8],expectedLots:['W-09','W-07']});
  assert.deepEqual(source.meters,[8,11]);
  assert.deepEqual(source.expectedLots,['W-07','W-09']);
  const verifier=new ExportVerification(source);
  assert.equal(verifier.allows(8),true);
  assert.equal(verifier.allows(20),false);
  verifier.observe(frame.subarray(0,4));
  verifier.observe(frame.subarray(4));
  verifier.finish();
  for (const patch of [{meters:[8,8]},{expectedLots:['W-07','W-07']},{extra:'z'},
                      {byteLength:-1},{contentDigest:'x'},{meters:[]},{byteLength:0}]) {
    assert.throws(() => validateDeclaration({...source,...patch}));
  }
});

test('short, oversized and changed files fail at their own boundary', () => {
  const declared={batch:'A-07',byteLength:frame.length,contentDigest:sha256(frame),meters:[8],expectedLots:[]};
  const short=new ExportVerification(declared);
  short.observe(frame.subarray(0,-1));
  assert.throws(() => short.finish(),{code:'export-size'});
  const long=new ExportVerification(declared);
  assert.throws(() => long.observe(Buffer.concat([frame,frame])),{code:'export-size'});
  const changed=new ExportVerification(declared);
  changed.observe(encode(opening,8,24));
  assert.throws(() => changed.finish(),{code:'export-digest'});
});

test('fixture conversion binds exact synthetic bytes and locates malformed input', () => {
  const line=JSON.stringify({meter:8,serial:23,...opening});
  const value=encodeFixture(line+'\n','A-07');
  assert.deepEqual(value.buffer,frame);
  assert.deepEqual(value.declaration,{batch:'A-07',byteLength:frame.length,contentDigest:sha256(frame),meters:[8],expectedLots:['W-07']});
  assert.throws(() => encodeFixture(line+'\n!','A-07'),/fixture line 2/);
  assert.throws(() => encodeFixture(JSON.stringify({meter:8,serial:24,action:'open',crop:'other',grams:600,lot:'W-07'}),'A-07'),/unknown crop/);
  assert.throws(() => encodeFixture('  ','A-07'),/no instrument events/);
});

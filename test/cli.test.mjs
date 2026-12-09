import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../audit.mjs', import.meta.url));
const sample = fileURLToPath(new URL('../examples/run.json', import.meta.url));
const run = (path, ...rest) => spawnSync(process.execPath, [cli, path, ...rest], {encoding:'utf8'});
const fixture = events => ({runs:[{id:'run1',prefix:'BOX-',width:3,first:1,last:1}],events});
const print = (id, impression, serial='BOX-001') => ({id,type:'print',serial,impression});
const spoil = (id, impression) => ({id,type:'spoil',impression});
const reprint = (id, impression, replaces, serial='BOX-001') => ({id,type:'reprint',serial,impression,replaces});
function execute(input, ...args) {
  const d = mkdtempSync(join(tmpdir(), 'label-audit-'));
  try {
    const path = join(d, 'input.json');
    writeFileSync(path, JSON.stringify(input));
    return run(path, ...args);
  } finally { rmSync(d, { recursive:true, force:true }); }
}

test('synthetic demo distinguishes spoil, missing, duplicate, replay and unexpected', () => {
  const p = run(sample, '--strict');
  assert.equal(p.status, 1, p.stderr);
  const x = JSON.parse(p.stdout);
  assert.equal(x.result, 'hold');
  assert.deepEqual(x.runs, [
    {id:'cartons',expected:5,usableOnce:2,missing:2,duplicate:1},
    {id:'pallets',expected:1,usableOnce:1,missing:0,duplicate:0},
  ]);
  assert.deepEqual(x.totals, {authorizedSerials:6,physicalImpressions:8,spoiledImpressions:3});
  assert.deepEqual(x.replayedEvents, ['evt06']);
  assert.deepEqual(x.missing.map(r => r.serial), ['BOX-0103','BOX-0104']);
  assert.deepEqual(x.duplicates[0].usable, ['b1','b2']);
  assert.deepEqual(x.unexpected, [{impression:'x1',serial:'BOX-0110',spoiled:true}]);
});
test('sufficient reprint chain clears without double counting', () => {
  const p = execute(fixture([print('p1','a'),spoil('s1','a'),reprint('r1','b','a'),
    spoil('s2','b'),reprint('r2','c','b')]), '--strict');
  assert.equal(p.status, 0, p.stderr);
  const x = JSON.parse(p.stdout);
  assert.equal(x.result, 'clear');
  assert.equal(x.runs[0].usableOnce, 1);
  assert.equal(x.totals.physicalImpressions, 3);
});
test('spoiling one of two live impressions leaves exactly one', () => {
  const p = execute(fixture([print('p1','a'),print('p2','b'),spoil('s1','b')]), '--strict');
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(JSON.parse(p.stdout).duplicates, []);
});
test('authorization compares padded serial text exactly', () => {
  const p = execute(fixture([print('p1','a','BOX-1')]), '--strict');
  assert.equal(p.status, 1, p.stderr);
  const x = JSON.parse(p.stdout);
  assert.equal(x.missing[0].serial, 'BOX-001');
  assert.equal(x.unexpected[0].serial, 'BOX-1');
});
test('unexpected usable duplicates are visible with no run ID', () => {
  const p = execute(fixture([print('p1','a'),print('p2','b','BOX-002'),print('p3','c','BOX-002')]), '--strict');
  assert.equal(p.status, 1, p.stderr);
  assert.deepEqual(JSON.parse(p.stdout).duplicates, [{ serial:'BOX-002',run:null,usable:['b','c'] }]);
});
test('repeat event key order does not affect identity', () => {
  const e = print('p1','a');
  const p = execute(fixture([e,{impression:e.impression,serial:e.serial,id:e.id,type:e.type}]), '--strict');
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(JSON.parse(p.stdout).replayedEvents, ['p1']);
});
test('rejects ID conflicts, unknown spoils and impossible replacement chains', () => {
  for (const [events,error] of [
    [[print('p1','a'),print('p1','b')],/conflicting reuse/],
    [[print('p1','a'),print('p2','a')],/duplicate impression/],
    [[spoil('s1','a')],/previously usable/],
    [[print('p1','a'),reprint('r1','b','a')],/unreplaced spoiled/],
    [[print('p1','a'),spoil('s1','a'),reprint('r1','b','a','BOX-002')],/same serial/],
    [[print('p1','a'),spoil('s1','a'),reprint('r1','b','a'),reprint('r2','c','a')],/unreplaced spoiled/],
  ]) {
    const p = execute(fixture(events), '--strict');
    assert.equal(p.status, 2, p.stderr);
    assert.match(p.stderr,error);
    assert.equal(p.stdout,'');
  }
});
test('rejects overlapping, over-limit and unrepresentable authorized ranges', () => {
  const x = fixture([]);
  const r = x.runs[0];
  for (const [runs, error] of [
    [[r,{...r,id:'run2'}],/overlapping authorized/],
    [[{...r,width:6,last:999999}],/limit exceeded/],
    [[{...r,width:1,last:12}],/invalid width/],
  ]) {
    const p = execute({...x,runs});
    assert.equal(p.status,2,p.stderr);
    assert.match(p.stderr,error);
  }
});
test('non-strict output preserves a hold without failing the invocation', () => {
  const p = execute(fixture([]));
  assert.equal(p.status,0,p.stderr);
  assert.equal(JSON.parse(p.stdout).result,'hold');
});

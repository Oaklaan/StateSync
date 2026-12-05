// Integration test: two devices, offline edits, merge, conflict detection, idempotency.
const os = require('os');
const path = require('path');
process.env.DATA_FILE = path.join(os.tmpdir(), `statesync-test-${Date.now()}.json`);
const assert = require('assert');
const WebSocket = require('ws');
const { server } = require('../server');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function client(port, user, device) {
  const ws = new WebSocket(`ws://localhost:${port}/ws?u=${user}&d=${device}`);
  const log = [];
  ws.on('message', (raw) => log.push(JSON.parse(raw)));
  const opened = new Promise((r) => ws.on('open', r));
  return {
    ws, log, opened,
    push: (ops) => ws.send(JSON.stringify({ type: 'push', id: String(Math.random()), ops })),
    last: (type) => [...log].reverse().find((m) => m.type === type),
    all: (type) => log.filter((m) => m.type === type),
  };
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  const U = 'tester';

  // 1. A writes state; B joins later and reconstructs it
  const A = client(port, U, 'laptop-a'); await A.opened; await wait(50);
  A.push([
    { key: 'dash.title', v: 'Sales', t: 100, base: 0 },
    { key: 'ui.tab', v: 'data', t: 101, base: 0 },
    { key: 'draft.notes', v: 'unsaved idea', t: 102, base: 0 },
  ]);
  await wait(100);
  assert.deepStrictEqual(A.last('ack').accepted.length, 3, 'A: all three ops accepted');

  const B = client(port, U, 'tablet-b'); await B.opened; await wait(100);
  const hello = B.last('hello');
  assert.strictEqual(hello.fields['dash.title'].v, 'Sales');
  assert.strictEqual(hello.fields['draft.notes'].v, 'unsaved idea');
  assert.strictEqual(hello.fields['ui.tab'].v, 'data');
  console.log('✓ new device reconstructs full state on connect');

  // 2. live fan-out
  A.push([{ key: 'workflow.stage', v: 'Review', t: 110, base: 0 }]);
  await wait(100);
  assert.strictEqual(B.last('ops').ops[0].v, 'Review');
  console.log('✓ live ops fan out to other devices');

  // 3. concurrent edits to DIFFERENT fields merge without conflict
  A.push([{ key: 'w:1:title', v: 'A-title', t: 200, base: 0 }]);
  B.push([{ key: 'w:1:value', v: 'B-value', t: 201, base: 0 }]);
  await wait(150);
  const doc = await (await fetch(`http://localhost:${port}/api/state?u=${U}`)).json();
  assert.strictEqual(doc.fields['w:1:title'].v, 'A-title');
  assert.strictEqual(doc.fields['w:1:value'].v, 'B-value');
  assert.strictEqual(doc.conflicts.length, 0);
  console.log('✓ edits to different fields of one widget merge cleanly');

  // 4. concurrent edit of the SAME field: both saw t=100, B's edit is newer → B wins, A is notified
  B.push([{ key: 'dash.title', v: 'Sales (B)', t: 300, base: 100 }]);
  await wait(100);
  A.push([{ key: 'dash.title', v: 'Sales (A, was offline)', t: 250, base: 100 }]);
  await wait(150);
  const rej = A.last('ack').rejected;
  assert.strictEqual(rej.length, 1);
  assert.strictEqual(rej[0].current.v, 'Sales (B)');
  const c = A.last('conflicts').items[0];
  assert.strictEqual(c.lost.d, 'laptop-a');
  assert.strictEqual(c.lost.v, 'Sales (A, was offline)');
  assert.strictEqual(c.won.d, 'tablet-b');
  console.log('✓ same-field clash: newer write wins, loser gets a conflict record');

  // 5. newer-but-concurrent write that overwrites an unseen value also records the loser
  B.push([{ key: 'draft.notes', v: 'B notes', t: 400, base: 102 }]);
  await wait(100);
  A.push([{ key: 'draft.notes', v: 'A notes', t: 500, base: 102 }]);
  await wait(150);
  const c2 = B.all('conflicts').map((m) => m.items).flat().find((x) => x.key === 'draft.notes');
  assert.ok(c2 && c2.lost.d === 'tablet-b', 'B told its draft.notes edit was overwritten');
  console.log('✓ overwritten concurrent edit is reported to the losing device');

  // 6. idempotent retry
  A.push([{ key: 'draft.notes', v: 'A notes', t: 500, base: 102 }]);
  await wait(100);
  assert.strictEqual(A.last('ack').accepted.length, 1);
  const doc2 = await (await fetch(`http://localhost:${port}/api/state?u=${U}`)).json();
  assert.strictEqual(doc2.conflicts.filter((x) => x.key === 'draft.notes').length, 1, 'no duplicate conflict on retry');
  console.log('✓ re-delivered ops are idempotent');

  // 7. users are isolated
  const Z = client(port, 'someone-else', 'x'); await Z.opened; await wait(100);
  assert.deepStrictEqual(Object.keys(Z.last('hello').fields), []);
  console.log('✓ users are isolated');

  A.ws.close(); B.ws.close(); Z.ws.close();
  server.close();
  setTimeout(() => process.exit(0), 100);
  console.log('\nAll sync tests passed.');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });

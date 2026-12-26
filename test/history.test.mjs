import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { History } from '../key/history.mjs';
import { appendFrame } from '../key/frames.mjs';

function turn(db, owner, text, id) {
  return db.open(owner, id, { text, requestId: randomUUID() }, randomUUID(), 'gpt-5.4');
}

test('history pages and title search are scoped and ordered across interleaved owners', () => {
  const db = new History(':memory:');
  try {
    for (let i = 0; i < 45; i++) {
      for (const owner of ['first', 'other']) {
        const row = turn(db, owner, owner + ' 列表 ' + i);
        db.save(owner, row.id, row.turnId, 'done', 'completed');
      }
    }
    const first = db.list('first', {});
    const next = db.list('first', { cursor: first.cursor });
    assert.equal(first.total, 45); assert.equal(next.cursor, null);
    const titles = [...first.threads, ...next.threads].map(row => row.title);
    assert.deepEqual(titles, Array.from({ length: 45 }, (_, index) => 'first 列表 ' + (44 - index)));
    assert.equal(db.list('first', { search: 'other' }).total, 0);
    assert.equal(db.list('first', { search: 'FIRST' }).total, 45);
    assert.throws(() => db.list('first', { cursor: '-1' }), error => error.status === 400);

    const id = first.threads[0].id;
    for (let i = 1; i <= 72; i++) {
      const row = turn(db, 'first', '轮次 ' + i, id);
      db.save('first', id, row.turnId, 'result' + i, i === 50 ? 'failed' : i === 60 ? 'interrupted' : 'completed');
    }
    let page = db.history('first', { id });
    assert.equal(page.turns.length, 20);
    let combined = page.turns;
    while (page.cursor) {
      page = db.history('first', { id, cursor: page.cursor });
      combined = [...page.turns, ...combined];
    }
    assert.equal(combined.length, 73);
    assert.equal(new Set(combined.map(t => t.id)).size, 73);
    assert.equal(combined.at(-1).messages[0].text, '轮次 72');
    const context = db.context('first', id);
    assert.equal(context.length, 64);
    assert.ok(!context.some(row => ['轮次 50', '轮次 60'].includes(row.prompt)));
    assert.equal(context.at(-1).prompt, '轮次 72');
    assert.throws(() => db.context('other', id), error => error.status === 404);
  } finally { db.close(); }
});

test('context budget retains complete recent question/answer pairs and keeps older text in history', () => {
  const db = new History(':memory:');
  try {
    const base = turn(db, 'a', 'initial');
    db.save('a', base.id, base.turnId, 'x'.repeat(70_000), 'completed');
    const second = turn(db, 'a', 'followup', base.id);
    db.save('a', base.id, second.turnId, 'y'.repeat(55_000), 'completed');
    assert.deepEqual(db.context('a', base.id).map(r => r.prompt), ['followup']);
    assert.equal(db.history('a', { id: base.id }).turns[0].messages[1].text.length, 70_000);
  } finally { db.close(); }
});

test('an interrupted process never replays a paid turn or accepts a late update', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'bridge-history-'));
  const file = join(folder, 'test.sqlite');
  let db = new History(file);
  try {
    const requestId = randomUUID();
    const active = db.open('a', null, { text: 'work', requestId }, 'fingerprint', 'gpt-5.4');
    db.save('a', active.id, active.turnId, 'halfway', 'inProgress');
    db.close();
    db = new History(file);
    const page = db.history('a', active);
    assert.equal(page.running, false);
    assert.equal(page.turns[0].status, 'interrupted');
    assert.equal(page.turns[0].messages[1].text, 'halfway');
    assert.equal(db.request('a', requestId, 'fingerprint').turnId, active.turnId);
    assert.equal(db.save('a', active.id, active.turnId, 'late', 'completed'), false);
    assert.equal(db.context('a', active.id).length, 0);
  } finally { db.close(); await rm(folder, { recursive: true, force: true, maxRetries: 3 }); }
});

test('stream optimization refuses to append on replacement, turn switch or completion', () => {
  const frame = (text, id = 't', running = true) => ({ running, turns: [{ id, status: running ? 'inProgress' : 'completed',
    messages: [{ role: 'user', text: 'q' }, { id: 'm', role: 'assistant', text }] }] });
  const before = frame('你好🐈');
  assert.equal(appendFrame(before, before), null);
  assert.equal(appendFrame(before, frame('新的文本')), undefined);
  assert.equal(appendFrame(before, frame('你好🐈再见', 'b')), undefined);
  assert.equal(appendFrame(before, frame('你好🐈再见', 't', false)), undefined);
  assert.deepEqual(appendFrame(before, frame('你好🐈abc')), {
    type: 'delta', turnId: 't', itemId: 'm', offset: 4, text: 'abc',
  });
});

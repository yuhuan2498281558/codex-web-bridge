import { strict as assert } from 'node:assert';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixture, keyA, keyB, until } from './key-harness.mjs';
import { runCodex, checkCodex } from '../key/codex.mjs';
import { resolveCodex } from '../rpc.mjs';

const folder = await mkdtemp(join(tmpdir(), 'key-codex-'));
const root = join(folder, '临时 runtime');
const db = join(folder, 'history.sqlite');
const binary = resolveCodex(process.env.BRIDGE_CODEX);
const secret = randomBytes(32);
const seen = [];
let upstreamStatus;
const options = { secret, db, root, binary, runner: runCodex, modelOptions: {
  models: ['gpt-5.4', 'gpt-5.4-mini', 'gpt-6.3-astra', 'gpt-6.2-sol'],
  responseStatus: () => upstreamStatus,
  onCall(payload, auth) {
    const body = JSON.stringify(payload);
    seen.push({ account: auth === 'Bearer ' + keyA ? 'A' : auth === 'Bearer ' + keyB ? 'B' : 'unknown',
      hasA: body.includes('Alpha-marker'), hasB: body.includes('Beta-marker'), includesAnswer: body.includes('条测试消息'),
      model: payload.model, tools: payload.tools === undefined ? 0 : payload.tools.length, store: payload.store,
      containsKey: body.includes(keyA) || body.includes(keyB) });
  },
} };
let site;
const assertions = [];
function pass(label) { assertions.push(label); console.log('PASS', label); }
async function terminal(user, id) {
  return until(async () => {
    const page = await user.api('threads/' + id);
    return page.running ? false : page.turns.at(-1);
  });
}
try {
  await mkdir(root);
  const version = await checkCodex(root, binary);
  console.log('Codex', version, 'with real app-server and a loopback Responses API');
  site = await fixture(options);
  const a = site.user(), b = site.user();
  await Promise.all([a.login(keyA), b.login(keyB)]);
  const first = { requestId: randomUUID(), text: 'Alpha-marker' };
  const [ra, rb] = await Promise.all([a.api('threads', first), b.api('threads', { text: 'Beta-marker' })]);
  const [ta, tb] = await Promise.all([terminal(a, ra.id), terminal(b, rb.id)]);
  assert.equal(ta.status, 'completed'); assert.equal(tb.status, 'completed');
  assert.equal(seen.length, 2);
  assert.ok(seen.some(call => call.account === 'A' && call.hasA && !call.hasB));
  assert.ok(seen.some(call => call.account === 'B' && call.hasB && !call.hasA));
  assert.ok(seen.every(call => call.tools === 0 && !call.containsKey));
  pass('concurrent A/B requests use separate upstream headers, contexts and empty tool lists');

  const path = 'threads/' + ra.id;
  const active = await a.api(path + '/messages', { text: '测试实时回复和中止' });
  const stream = await a.raw(path + '/live');
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let received = '';
  while (!received.includes('已收到第')) {
    const { done, value } = await reader.read();
    assert.ok(!done);
    received += decoder.decode(value, { stream: true });
    // A compact frame may also contain the completed turn; inspect the new one.
    const lines = received.trim().split('\n');
    const latest = JSON.parse(lines.at(-1)).turns?.at(-1);
    if (!latest?.messages.some(m => m.role === 'assistant' && m.text === '已收到第')) received = '';
  }
  await reader.cancel();
  assert.equal((await b.raw(path + '/stop', { turnId: active.turnId })).status, 404);
  await a.api(path + '/stop', { turnId: active.turnId });
  assert.equal((await terminal(a, ra.id)).status, 'interrupted');
  pass('live partial text, foreign stop rejected and correct key interrupted');

  await site.close(); site = undefined;
  for (const name of await readdir(folder)) {
    if (!name.startsWith('history.sqlite')) continue;
    const data = await readFile(join(folder, name));
    assert.ok(!data.includes(keyA) && !data.includes(keyB));
  }
  assert.equal((await readdir(root)).length, 0);
  pass('temporary Codex homes removed and neither synthetic key stored in SQLite');

  site = await fixture({ ...options, modelOptions: { ...options.modelOptions, slowRound: -1 } });
  const nextA = site.user(), nextB = site.user();
  await Promise.all([nextA.login(keyA), nextB.login(keyB)]);
  assert.equal((await nextA.api('threads')).threads[0].id, ra.id);
  assert.equal((await nextB.api('threads')).threads[0].id, rb.id);
  const duplicate = await nextA.api('threads', first);
  assert.equal(duplicate.turnId, ra.turnId);
  assert.equal(duplicate.duplicate, true);
  assert.equal(seen.length, 3);
  pass('stable per-key history and idempotency after full service restart');

  const resumed = await nextA.api(path + '/messages', { text: '继续对话', model: 'gpt-5.4-mini' });
  assert.equal(resumed.id, ra.id);
  assert.equal((await terminal(nextA, ra.id)).status, 'completed');
  const call = seen.at(-1);
  assert.equal(call.account, 'A'); assert.equal(call.model, 'gpt-5.4-mini');
  assert.ok(call.hasA && !call.hasB && call.includesAnswer && call.tools === 0 && !call.containsKey);
  assert.equal(seen.length, 4);
  pass('same conversation resumes with correct completed context and changed model');
  for (const model of ['gpt-6.3-astra', 'gpt-6.2-sol']) {
    const result = await nextB.api('threads', { text: 'Beta-marker', model });
    assert.equal((await terminal(nextB, result.id)).status, 'completed');
    assert.equal(seen.at(-1).model, model);
    assert.equal(seen.at(-1).account, 'B');
    assert.equal(seen.at(-1).hasA, false);
  }
  assert.equal(seen.length, 6);
  assert.ok(seen.every(call => !call.containsKey && call.tools === 0 && call.store === false));
  pass('CPR-style model names forwarded unchanged, storage disabled and no tools advertised');
  for (const [code, expected] of [[429, /额度|限流/], [402, /额度/], [401, /Key 已失效/], [503, /未能完成/]]) {
    upstreamStatus = code;
    const before = seen.length;
    const result = await nextA.api('threads', { text: 'provider error', model: 'gpt-6.3-astra' });
    const row = await terminal(nextA, result.id);
    assert.equal(row.status, 'failed');
    assert.match(row.error, expected);
    assert.ok(!JSON.stringify(row).includes('Private upstream error text'));
    assert.equal(seen.length, before + 1);
  }
  pass('HTTP 429, 402, 401 and 503 mapped to safe messages without duplicate model calls');
  console.log('Verified', assertions.length, 'groups with', seen.length, 'local model requests. No production endpoint used.');
} finally {
  await site?.close();
  await rm(folder, { recursive: true, force: true, maxRetries: 4 });
}

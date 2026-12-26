import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fixture, keyA, keyB, until } from './key-harness.mjs';
import { providersFrom } from '../key/provider.mjs';
import { trustedOrigin } from '../http.mjs';

const withSite = (name, fn, options = {}) => test(name, async () => {
  const site = await fixture(options);
  try { await fn(site); } finally { await site.close(); }
});
const deny = status => error => error.status === status;
const stalled = async ({ text, signal }, update) => {
  update('partial ' + text);
  await once(signal, 'abort');
  return 'interrupted';
};

test('only explicit protected node origins and models can be configured', () => {
  for (const url of ['http://example.test/v1', 'https://user@example.test/v1', 'https://example.test/v1?secret=x',
    'https://example.test/v1#token', 'http://127.0.0.1:9000/v1', 'https://example.test/model']) {
    assert.throws(() => providersFrom([{ id: 'a', label: 'A', baseUrl: url }]));
  }
  assert.throws(() => trustedOrigin('http://remote.test'));
  assert.throws(() => trustedOrigin('https://chat.example.test/a'));
  assert.equal(trustedOrigin('https://chat.example.test:12345').port, '12345');
  assert.equal(providersFrom([{ id: 'a', label: 'A', baseUrl: 'https://example.test/v1/' }]).get('a').baseUrl,
    'https://example.test/v1');
});

withSite('anonymous page shows only login, strict request origin and logout', async site => {
  const a = site.user();
  const loginPage = await fetch(site.address);
  assert.equal(loginPage.headers.get('cache-control'), 'no-store');
  assert.match(loginPage.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(await loginPage.text(), /使用 API Key 登录/);
  await assert.rejects(a.api('threads'), deny(401));
  const info = await a.api('bootstrap');
  assert.equal(info.providers.length, 2);
  assert.ok(!JSON.stringify(info).includes('127.0.0.1'));
  assert.equal((await a.raw('login', { key: keyA, provider: 'first' }, { Origin: 'https://wrong.test' })).status, 403);
  assert.equal((await a.raw('login', { key: 'fixture-not-enabled', provider: 'first' })).status, 401);
  const login = await a.login();
  assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  const html = await (await fetch(site.address, { headers: a.header() })).text();
  assert.ok(!html.includes(keyA) && html.includes('name="bridge-view"'));
  assert.doesNotMatch(html, /id="chat-tab"|id="private-form"|chat-history\.js/);
  for (const name of ['login.js', 'chat-history.js', 'history-worker.js', 'zip.min.js']) {
    const asset = await fetch(site.address + '/' + name, { headers: a.header() });
    assert.ok([403, 404].includes(asset.status));
  }
  assert.equal((await a.raw('threads', undefined, { 'X-Chat-Bridge': '0' })).status, 403);
  assert.equal((await a.raw('status', undefined, { 'X-Bridge-View': 'other-tab' })).status, 401);
  await a.api('logout', {});
  await assert.rejects(a.api('threads'), deny(401));
});

withSite('a public model catalogue is not accepted as login proof', async site => {
  const res = await site.user().raw('login', { key: keyA, provider: 'first' });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, 'provider_auth_required');
}, { modelOptions: { publicList: true } });

withSite('sandboxed renderer can load fixed scripts without cookies and cannot read conversation data', async site => {
  const renderer = await fetch(site.address + '/diagram.html');
  assert.equal(renderer.status, 200);
  const policy = renderer.headers.get('content-security-policy');
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /sandbox allow-scripts/);
  assert.doesNotMatch(policy, /allow-same-origin/);
  for (const file of ['diagram.js', 'mermaid.min.js']) {
    const script = await fetch(site.address + '/' + file);
    assert.equal(script.status, 200);
    assert.match(script.headers.get('content-type'), /javascript/);
    await script.body.cancel();
  }
  const blocked = await site.user().raw('threads', undefined, { Origin: 'null' });
  assert.equal(blocked.status, 403);
});

test('only permitted models are shown, removed models never start a paid job or silently switch', async () => {
  const models = ['gpt-6.2-sol', 'gpt-6.3-astra', 'image-only'];
  const site = await fixture({ modelOptions: { models }, allowedModels: models.slice(0, 2) });
  try {
    const user = site.user();
    await user.login();
    const catalog = await user.api('models');
    assert.deepEqual(catalog.models.map(m => m.id), ['gpt-6.2-sol', 'gpt-6.3-astra']);
    const original = catalog.current;
    const thread = await user.api('threads', { text: 'first', model: original });
    models.shift();
    await assert.rejects(user.api('threads', { text: 'new', model: original }), e => e.code === 'model_unavailable');
    await assert.rejects(user.api('threads/' + thread.id + '/messages', { text: 'continue' }),
      e => e.code === 'model_unavailable');
    assert.equal((await user.api('threads')).total, 1);
    assert.equal((await user.api('threads/' + thread.id)).turns.length, 1);
    assert.equal((await user.api('models')).current, 'gpt-6.3-astra');
    await user.api('threads/' + thread.id + '/messages', { text: 'new choice', model: 'gpt-6.3-astra' });
    assert.equal((await user.api('threads/' + thread.id)).thread.model, 'gpt-6.3-astra');
  } finally { await site.close(); }
});

withSite('two keys and two nodes have independent threads, metadata, edits, streams and model choices', async site => {
  const [a, b, c] = [site.user(), site.user(), site.user()];
  await Promise.all([a.login(), b.login(keyB), c.login(keyA, 'second')]);
  const requestId = randomUUID();
  const first = await a.api('threads', { text: 'alpha 专属记录', requestId });
  const second = await b.api('threads', { text: 'beta 专属记录', requestId });
  assert.notEqual(first.id, second.id);
  const path = 'threads/' + first.id;
  await until(async () => !(await a.api(path)).running);
  assert.equal((await a.api('threads')).total, 1);
  assert.equal((await b.api('threads?q=alpha')).total, 0);
  assert.equal((await c.api('threads')).total, 0);
  assert.equal((await a.api(path)).turns.at(-1).messages.at(-1).text, '收到 alpha 专属记录');
  for (const other of [b, c]) {
    for (const target of [path, path + '/live', 'models?thread=' + first.id]) {
      const response = await other.raw(target);
      assert.equal(response.status, 404, target);
      assert.ok(!(await response.text()).includes('alpha'));
    }
    for (const [action, input] of Object.entries({ edit: { title: 'wrong' }, messages: { text: 'wrong' },
      stop: { turnId: first.turnId }, download: { path: 'test' } })) {
      await assert.rejects(other.api(path + '/' + action, input), deny(404));
    }
  }
  await a.api(path + '/edit', { title: '新的会话标题', archived: true });
  assert.equal((await a.api('threads')).total, 0);
  assert.equal((await a.api('threads?archived=1')).threads[0].title, '新的会话标题');
  assert.equal((await b.api('threads?archived=1')).total, 0);
  await assert.rejects(a.api(path + '/messages', { text: '缺少恢复指令' }), deny(409));
  const next = await a.api(path + '/messages', { text: '恢复', restore: true, model: 'gpt-5.4-mini' });
  assert.equal(next.id, first.id);
  assert.equal((await a.api('models?thread=' + first.id)).current, 'gpt-5.4-mini');
  const another = site.user(); await another.login(keyA);
  assert.equal((await another.api('threads')).threads[0].id, first.id);
  assert.equal((await another.api(path)).turns.length, 2);
});

withSite('concurrent requests are idempotent, correctly scoped interrupt, logout closes active stream', async site => {
  const a = site.user(), b = site.user();
  await Promise.all([a.login(), b.login(keyB)]);
  const first = { text: 'one', requestId: randomUUID() };
  const [r1, r2] = await Promise.all([a.api('threads', first), a.api('threads', first)]);
  assert.equal(r1.id, r2.id);
  assert.equal(r1.turnId, r2.turnId);
  assert.equal(Boolean(r1.duplicate) !== Boolean(r2.duplicate), true);
  assert.equal((await a.api('threads')).total, 1);
  await assert.rejects(a.api('threads', { ...first, text: 'different' }), deny(409));
  await assert.rejects(a.api('threads', { text: 'another thread' }), deny(409));
  const concurrent = await b.api('threads', { text: 'two' });
  const path = 'threads/' + r1.id;
  const live = await a.raw(path + '/live');
  const reader = live.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /partial one/);
  await assert.rejects(b.api(path + '/stop', { turnId: r1.turnId }), deny(404));
  await assert.rejects(a.api(path + '/stop', { turnId: 'wrong' }), deny(409));
  await assert.rejects(a.api(path + '/edit', { archived: true }), deny(409));
  await a.api(path + '/stop', { turnId: r1.turnId });
  assert.equal((await a.api(path)).turns[0].status, 'interrupted');
  assert.equal((await b.api('threads/' + concurrent.id)).running, true);
  await a.api('logout', {});
  while (!(await reader.read()).done) { /* consume already queued frames */ }
  await b.api('threads/' + concurrent.id + '/stop', { turnId: concurrent.turnId });
}, { runner: stalled });

withSite('disabled key cannot send, key in prompt, unsupported model or remote paths rejected', async site => {
  const a = site.user();
  await a.login();
  for (const data of [{ text: keyA }, { text: 'hi', model: 'not-listed' }, { text: 'hi', effort: 'medium' }, { text: 'hi', cwd: '/outside' },
    { text: 'hi', baseUrl: 'https://other.invalid/v1' }, { text: 'hi', owner: 'other' }, { text: 'hi', sandbox: 'wrong' }]) {
    await assert.rejects(a.api('threads', data), deny(400));
  }
  site.valid.delete(keyA);
  await assert.rejects(a.api('threads', { text: 'no longer valid' }), deny(401));
  await assert.rejects(a.api('threads'), deny(401));
  assert.equal(site.provider.calls.length, 0);
});

withSite('a signed-in owner can stop the exact local turn during a provider outage', async site => {
  const a = site.user(), b = site.user();
  await Promise.all([a.login(), b.login(keyB)]);
  const job = await a.api('threads', { text: 'stop during outage' });
  const path = 'threads/' + job.id + '/stop';
  site.provider.close();
  await assert.rejects(a.api('threads', { text: 'another paid request' }), deny(503));
  await assert.rejects(b.api(path, { turnId: job.turnId }), deny(404));
  await assert.rejects(a.api(path, { turnId: 'stale' }), deny(409));
  assert.equal((await a.raw(path, { turnId: job.turnId }, { 'X-Bridge-View': 'stale' })).status, 401);
  assert.deepEqual(await a.api(path, { turnId: job.turnId }), { ok: true });
  await assert.rejects(a.api(path, { turnId: job.turnId }), deny(409));
  await assert.rejects(a.api('threads'), deny(503));
}, { runner: stalled, recheckMs: 0 });

withSite('old tab cannot accidentally send its draft under a new key', async site => {
  const a = site.user();
  await a.login(keyA);
  const firstView = a.header()['X-Bridge-View'];
  await a.login(keyB);
  const stale = await a.raw('threads', { requestId: randomUUID(), text: 'draft for A' }, { 'X-Bridge-View': firstView });
  assert.equal(stale.status, 401);
  assert.equal((await a.api('threads')).total, 0);
});

withSite('server limit across keys is distinct from per-key busy state', async site => {
  const a = site.user(), b = site.user();
  await Promise.all([a.login(), b.login(keyB)]);
  await a.api('threads', { text: 'in progress' });
  await assert.rejects(b.api('threads', { text: 'wait' }), e => e.status === 429 && e.code === 'capacity');
  assert.equal((await b.api('threads')).total, 0);
}, { runner: stalled, concurrency: 1 });

withSite('session expires server-side, including previously opened stream', async site => {
  const a = site.user(); await a.login();
  const row = await a.api('threads', { text: 'session expiry' });
  const stream = await a.raw('threads/' + row.id + '/live');
  const reader = stream.body.getReader();
  assert.equal((await reader.read()).done, false);
  await sleep(600);
  assert.equal((await reader.read()).done, true);
  await assert.rejects(a.api('threads'), deny(401));
}, { sessionSeconds: 0.4 });

withSite('live updates negotiate deltas, and the last complete snapshot reconciles all text', async site => {
  const user = site.user(); await user.login();
  const row = await user.api('threads', { text: 'stream' });
  const response = await user.raw('threads/' + row.id + '/live', undefined, { 'X-Bridge-Stream': 'delta-v1' });
  const decoder = new TextDecoder();
  let text = '', deltas = 0, buffer = '', complete = false;
  for await (const bytes of response.body) {
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split('\n'); buffer = lines.pop();
    for (const line of lines) {
      const frame = JSON.parse(line);
      if (frame.type === 'delta') {
        assert.equal(frame.offset, text.length);
        text += frame.text;
        deltas++;
      } else if (frame.type === 'snapshot') {
        text = frame.turns.at(-1).messages.at(-1).text;
        if (!frame.running) complete = true;
      }
    }
    if (complete) break;
  }
  assert.ok(deltas > 0);
  assert.equal(text, '甲乙丙丁戊己庚辛');
}, { runner: async (job, update) => {
  let content = '';
  for (const character of '甲乙丙丁戊己庚辛') { content += character; update(content); await sleep(70); }
  return 'completed';
} });

withSite('aborted or failed jobs are released without resending and never contribute partial context', async site => {
  const a = site.user(); await a.login();
  const row = await a.api('threads', { text: 'timeout' });
  const view = await until(async () => {
    const page = await a.api('threads/' + row.id);
    return page.running ? null : page;
  });
  assert.equal(view.turns.at(-1).status, 'failed');
  assert.match(view.turns.at(-1).error, /时间上限/);
  assert.equal((await a.api('status')).runningThread, null);
}, { runner: stalled, timeoutMs: 80 });

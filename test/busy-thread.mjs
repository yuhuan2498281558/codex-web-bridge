// End-to-end check on the installed Mac and website. Only touches its own disposable threads.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { Codex } from '../rpc.mjs';

const [loginPath, binary] = process.argv.slice(2);
const loginFile = await readFile(loginPath, 'utf8');
const base = new URL(loginFile.match(/^地址：(.+)$/m)[1]);
const password = loginFile.match(/^密码：(.+)$/m)[1];
const authorization = 'Basic ' + Buffer.from('bridge:' + password).toString('base64');
async function api(path, payload) {
  const headers = { authorization, 'X-Chat-Bridge': '1' };
  if (payload) Object.assign(headers, { origin: base.origin, 'Content-Type': 'application/json' });
  const response = await fetch(new URL('api/' + path, base), {
    method: payload ? 'POST' : 'GET', headers, body: payload ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(85000),
  });
  return { status: response.status, body: await response.json() };
}
async function replyAt(id, count) {
  for (let i = 0; i < 30; i++) {
    const result = await api('threads/' + id);
    assert.equal(result.status, 200, result.body.error);
    const turns = result.body.turns;
    if (turns.length >= count && turns.at(-1).status !== 'inProgress' && !result.body.running) {
      assert.equal(turns.at(-1).status, 'completed', turns.at(-1).error);
      return turns.at(-1).messages.filter(m => m.role === 'assistant').map(m => m.text).join(' ');
    }
    await sleep(1500);
  }
  throw new Error('No completed turn');
}

const cwd = process.cwd();
const ids = new Set();
const desktop = new Codex(binary, cwd);
let archived;
try {
  await desktop.initialize();
  const { thread } = await desktop.call('thread/start',
    { cwd, sandbox: 'read-only', runtimeWorkspaceRoots: [cwd], approvalPolicy: 'never' });
  ids.add(thread.id);
  const marker = 'lotus-' + randomBytes(4).toString('hex');
  const seed = '桥接占用测试：请记住 ' + marker + '。只回复 OK。不要调用工具。';
  const completed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Local test turn timed out')), 40000);
    desktop.on('notification', (method, params) => {
      if (method === 'turn/completed' && params.threadId === thread.id) {
        clearTimeout(timer);
        resolve(params.turn.status);
      }
    });
  });
  await desktop.call('turn/start', { threadId: thread.id, input: [{type: 'text', text: seed, text_elements: []}] });
  assert.equal(await completed, 'completed');
  await sleep(800);
  const prompt = '只回复我刚才让你记住的代号。不要调用工具。';
  const path = 'threads/' + thread.id + '/messages';
  const blocked = await api(path, { text: prompt });
  assert.equal(blocked.status, 409, blocked.body.error);
  assert.equal(blocked.body.code, 'thread_busy');
  console.log('Website identifies the occupied original and refuses concurrent writes');

  await sleep(800);
  const fork = await api(path, {text: prompt, fork: true});
  assert.equal(fork.status, 200, fork.body.error);
  assert.notEqual(fork.body.id, thread.id);
  ids.add(fork.body.id);
  assert.equal(fork.body.forked, true);
  assert.ok((await replyAt(fork.body.id, 2)).includes(marker));
  const original = await api('threads/' + thread.id);
  assert.equal(original.status, 200, original.body.error);
  assert.equal(original.body.turns.length, 1);
  console.log('Fork recalled the local context and left the original unchanged');

  const closing = once(desktop, 'closed');
  desktop.close();
  await closing;
  await sleep(800);
  const resumed = await api(path, { text: prompt });
  assert.equal(resumed.status, 200, resumed.body.error);
  assert.equal(resumed.body.id, thread.id);
  assert.equal(resumed.body.forked, false);
  assert.ok((await replyAt(thread.id, 2)).includes(marker));
  console.log('After the local writer closed, the website resumed the original thread');
} finally {
  desktop.close();
  await sleep(1300);
  if (ids.size) {
    archived = new Codex(binary, cwd);
    try {
      await archived.initialize();
      for (const threadId of ids) await archived.call('thread/archive', { threadId });
    } finally { archived.close(); }
  }
}

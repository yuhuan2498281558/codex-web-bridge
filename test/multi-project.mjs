// Exercises actual Mac Codex and disposable projects, without touching existing chats or files.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { Codex } from '../rpc.mjs';
import { makeAgent } from '../agent.mjs';

const binary = process.argv[2];
const mode = process.argv[3] || 'candidate';
const base = process.cwd();
const marker = randomBytes(5).toString('hex');
const tmp = await mkdtemp(join(base, 'bridge-verify-'));
const a = join(tmp, 'project-a'), b = join(tmp, 'project-b');
await Promise.all([mkdir(a), mkdir(b)]);
const admin = new Codex(binary, base);
const projects = [], threads = new Set();
const bridge = mode === 'candidate' ? makeAgent({ BRIDGE_WORKSPACE: base, BRIDGE_MODE: 'all',
  BRIDGE_SANDBOX: 'workspace-write', BRIDGE_CODEX: binary }) : null;

let live;
if (!bridge) {
  const credentials = await readFile(mode, 'utf8');
  const url = new URL(credentials.match(/^地址：(.+)$/m)[1]);
  const auth = 'Basic ' + Buffer.from('bridge:' + credentials.match(/^密码：(.+)$/m)[1]).toString('base64');
  live = async (path, data) => {
    const headers = { authorization: auth, 'X-Chat-Bridge': '1' };
    if (data) Object.assign(headers, { origin: url.origin, 'Content-Type': 'application/json' });
    const response = await fetch(new URL('api/' + path, url), {
      method: data ? 'POST' : 'GET', headers, body: data ? JSON.stringify(data) : undefined,
      signal: AbortSignal.timeout(85000),
    });
    const body = await response.json();
    if (!response.ok) throw Object.assign(new Error(body.error), { status: response.status });
    return body;
  };
}
async function api(action, path, opts, data) {
  return bridge ? bridge.request({action, ...opts}, data) : live(path, data);
}
async function responseFor(id, n) {
  for (let i = 0; i < 26; i++) {
    const result = await api('history', 'threads/' + id, {id});
    if (!result.running && result.turns.length >= n && result.turns.at(-1).status !== 'inProgress') {
      assert.equal(result.turns.at(-1).status, 'completed', result.turns.at(-1).error);
      await sleep(1000);
      return result;
    }
    await sleep(1500);
  }
  throw new Error('No completed response');
}

try {
  await admin.initialize();
  for (const [path, suffix] of [[a, 'A'], [b, 'B']]) {
    const name = '桥接验证 ' + marker + ' ' + suffix;
    const {project} = await admin.call('project/create', { name, roots: [{path}], idempotencyKey: marker + suffix });
    projects.push(project);
  }
  const catalog = await api('projects', 'projects?refresh=1', {fresh:true});
  const [pA, pB] = projects.map(project => catalog.projects.find(row => row.name === project.name));
  assert.ok(pA?.roots[0].write && pB?.roots[0].write);
  await assert.rejects(api('send', 'threads', {}, {
    project: pA.id, root: pB.roots[0].id, text: '不应发送',
  }), err => err.status === 409);
  console.log('Two projects are visible; the requested directory is validated against the selected project');

  const sent = await api('send', 'threads', {}, {project:pA.id, root:pA.roots[0].id,
    text: '桥接测试：请在当前目录新建 bridge-check.txt，内容只写 ' + marker +
      '。使用本机命令验证文件内容。不要访问网络，不要写入任何其他目录。完成后只回复 OK。'});
  threads.add(sent.id);
  const first = await responseFor(sent.id, 1);
  assert.equal(first.thread.project, pA.id);
  assert.equal(first.thread.write, true);
  assert.equal((await readFile(join(a, 'bridge-check.txt'), 'utf8')).trim(), marker);
  console.log('Web Codex modified and verified a file on the Mac in the selected project');

  const legacy = new Codex(binary, b);
  let other;
  try {
    await legacy.initialize();
    const {thread} = await legacy.call('thread/start', { cwd:b, sandbox:'read-only', approvalPolicy:'never' });
    other = thread.id;
    threads.add(other);
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Could not seed second conversation')), 40000);
      legacy.on('notification', (method, event) => {
        if (method === 'turn/completed' && event.threadId === other) {
          clearTimeout(timer); resolve(event.turn.status);
        }
      });
    });
    await legacy.call('turn/start', {threadId:other,
      input:[{type:'text',text:'请记住 ' + marker + '。不要调用工具，只回复 OK。',text_elements:[]}]});
    assert.equal(await done,'completed');
  } finally {
    const closed = once(legacy, 'closed');
    legacy.close();
    await closed;
  }
  const legacyPage = await api('history', 'threads/' + other, {id:other});
  assert.equal(legacyPage.thread.project, pB.id);
  assert.equal(legacyPage.thread.write, true);
  await admin.call('thread/archive', {threadId:other});
  const archived = await api('history', 'threads/' + other, {id:other});
  assert.equal(archived.thread.archived, true);
  await assert.rejects(api('send', 'threads/' + other + '/messages', {id:other},
    {text:'不应发送'}), err => err.status === 409);
  const resumed = await api('send', 'threads/' + other + '/messages', {id:other},
    {text:'只回复我让你记住的代号，不要调用工具。',restore:true});
  assert.equal(resumed.id, other);
  const final = await responseFor(other, 2);
  assert.equal(final.thread.archived, false);
  assert.ok(final.turns.at(-1).messages.some(item => item.role === 'assistant' && item.text.includes(marker)));
  console.log('Legacy chats are assigned by directory; an archived local chat resumed with its own context');
} finally {
  bridge?.close();
  for (const threadId of threads) {
    await admin.call('thread/archive', {threadId}).catch(() => {});
    await admin.call('thread/delete', {threadId}).catch(() => {});
  }
  for (const project of projects) {
    await admin.call('project/delete', {projectId:project.id}).catch(() => {});
  }
  admin.close();
  await rm(tmp, {recursive:true, force:true});
}

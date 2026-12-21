// Verify that the Mac can run two models on one disposable conversation.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeAgent } from '../agent.mjs';
import { Codex } from '../rpc.mjs';

const [binary, loginPath] = process.argv.slice(2);
const cwd = process.cwd();
const bridge = loginPath ? null : makeAgent({ BRIDGE_WORKSPACE: cwd, BRIDGE_CODEX: binary });
let live;
if (loginPath) {
  const file = await readFile(loginPath, 'utf8');
  const url = new URL(file.match(/^地址：(.+)$/m)[1]);
  const authorization = 'Basic ' + Buffer.from('bridge:' + file.match(/^密码：(.+)$/m)[1]).toString('base64');
  live = async (path, data) => {
    const headers = { authorization, 'X-Chat-Bridge': '1' };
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
const api = (action, path, opts, data) => bridge ? bridge.request({action, ...opts}, data) : live(path, data);
async function completed(id, count) {
  for (let i = 0; i < 28; i++) {
    const result = await api('history', 'threads/' + id, {id});
    if (!result.running && result.turns.length === count && result.turns.at(-1).status !== 'inProgress') {
      assert.equal(result.turns.at(-1).status, 'completed', result.turns.at(-1).error);
      await sleep(1000);
      return result.turns.at(-1);
    }
    await sleep(1500);
  }
  throw new Error('Model test did not finish');
}

let id;
try {
  const {models} = await api('models', 'models');
  assert.ok(models.length >= 2, 'Need two models in the local catalog');
  const first = models.find(m => m.id === 'gpt-6.2-sol') || models[0];
  const second = models.find(m => m.id === 'gpt-6.3-astra') || models.find(m => m.id !== first.id);
  await assert.rejects(api('send', 'threads', {}, {text:'不要发送', model:'bridge-nonexistent-model'}),
    e => e.status === 400);
  const marker = 'moss-' + randomBytes(4).toString('hex');
  const before = await api('send', 'threads', {}, {model:first.id,
    text:'桥接模型测试。记住代号 ' + marker + '，现在只回 OK。不要调用工具或修改文件。'});
  id = before.id;
  assert.equal(before.model, first.id);
  await completed(id, 1);
  assert.equal((await api('models','models?thread=' + id,{id})).current, first.id);
  const after = await api('send', 'threads/' + id + '/messages', {id}, {model:second.id,
    text:'只回复我上一条让你记住的代号。不要调用工具或修改文件。'});
  assert.equal(after.id, id);
  assert.equal(after.model, second.id);
  const last = await completed(id, 2);
  assert.ok(last.messages.some(m => m.role === 'assistant' && m.text.includes(marker)));
  assert.equal((await api('models','models?thread=' + id,{id})).current, second.id);
  console.log('Both models completed on one conversation; second model recalled the first turn and stayed selected.');
} finally {
  bridge?.close();
  if (id) {
    const cleaner = new Codex(binary, cwd);
    try {
      await cleaner.initialize();
      await cleaner.call('thread/archive',{threadId:id});
      await cleaner.call('thread/delete',{threadId:id});
    } finally { cleaner.close(); }
  }
}

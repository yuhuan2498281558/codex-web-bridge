// A disposable desktop-side turn must read as active until Codex confirms a stop.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeAgent } from '../agent.mjs';
import { Codex } from '../rpc.mjs';

const [binary, loginPath] = process.argv.slice(2);
const cwd = process.cwd();
const bridge = loginPath ? null : makeAgent({ BRIDGE_WORKSPACE: cwd, BRIDGE_CODEX: binary });
const desktop = new Codex(binary, cwd);
let live, id, confirmed;
if (loginPath) {
  const file = await readFile(loginPath, 'utf8'), base = new URL(file.match(/^地址：(.+)$/m)[1]);
  const authorization = 'Basic ' + Buffer.from('bridge:' + file.match(/^密码：(.+)$/m)[1]).toString('base64');
  live = async (path, data) => {
    const headers = { authorization, 'X-Chat-Bridge': '1' };
    if (data) Object.assign(headers, { origin: base.origin, 'Content-Type': 'application/json' });
    const response = await fetch(new URL('api/' + path, base), {
      method: data ? 'POST' : 'GET', headers, body: data ? JSON.stringify(data) : undefined,
      signal: AbortSignal.timeout(12000),
    });
    const value = await response.json();
    if (!response.ok) throw Object.assign(new Error(value.error), {status:response.status});
    return value;
  };
}
const query = (action, path) => bridge ? bridge.request({action, id}, {}) : live(path, action === 'stop' ? {} : undefined);
const history = () => query('history', 'threads/' + id);
async function until(check) {
  for (let i=0; i<36; i++) {
    try {
      const state = await history();
      if (check(state)) return state;
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    await sleep(300);
  }
  throw new Error('Expected status did not appear');
}
try {
  await desktop.initialize();
  const {thread} = await desktop.call('thread/start', {cwd, sandbox:'read-only', approvalPolicy:'never'});
  id = thread.id;
  desktop.on('notification',(method,event)=>{
    if (method === 'turn/completed' && event.threadId === id) confirmed = event.turn.status;
  });
  const {turn} = await desktop.call('turn/start',{threadId:id,input:[{type:'text',text:
    '临时状态验证：只运行本地 sleep 12 命令，再回复 OK。不读文件，不写文件，不使用网络。',text_elements:[]}]});
  const active = await until(state => state.turns.at(-1)?.id === turn.id);
  assert.equal(active.turns.at(-1).status,'inProgress');
  assert.equal(active.desktopRunning,true);
  assert.equal(active.running,false);
  await assert.rejects(query('stop','threads/' + id + '/stop'), e => e.status === 409);
  assert.equal(confirmed, undefined);
  console.log('Desktop execution appears active and cannot be stopped by the bridge');
  await desktop.call('turn/interrupt',{threadId:id,turnId:turn.id});
  const ended = await until(state => state.turns.at(-1)?.status === 'interrupted');
  assert.equal(confirmed,'interrupted');
  assert.equal(ended.desktopRunning,false);
  assert.equal(ended.running,false);
  console.log('Explicit desktop interruption appears as stopped, even while the desktop still owns the thread');
} finally {
  bridge?.close();
  if (!desktop.closed) {
    const ended = once(desktop,'closed');
    desktop.close();
    await ended;
  }
  if (id) {
    const service = new Codex(binary,cwd);
    try {
      await service.initialize();
      await service.call('thread/archive',{threadId:id});
      await service.call('thread/delete',{threadId:id});
    } finally { service.close(); }
  }
}

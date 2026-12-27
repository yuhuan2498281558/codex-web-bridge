import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { join, parse } from 'node:path';
import { makeAgent } from '../agent.mjs';
import { phoneFrame } from '../phone/frames.mjs';
import { directory, samePath, writableDirectory } from '../workspaces.mjs';

const cwd = directory(process.cwd());
const row = (name, dir) => ({ id: randomUUID(), cwd: dir, name, model: 'example', updatedAt: 100 });
class OldHost extends EventEmitter {
  constructor(items) { super(); this.items = items; }
  async initialize() { return this; }
  async call(method, params) {
    if (method === 'thread/list') {
      const start = Number(params.cursor) || 0;
      const data = params.archived ? [] : this.items.slice(start, start + params.limit);
      return { data, nextCursor: data.length && start + data.length < this.items.length ? String(start + data.length) : null };
    }
    if (method === 'model/list') return { data: [{ model: 'example', displayName: '示例' }] };
    throw new Error('Unexpected request ' + method);
  }
  close() { this.emit('closed'); }
}

test('Windows/npm compatibility projects native directories and finds older rows when the id hint is ignored', async () => {
  const items = Array.from({ length: 120 }, (_, i) => row('project ' + i, cwd));
  const other = row('outside', join(cwd, 'test'));
  const agent = makeAgent({ BRIDGE_WORKSPACE: cwd }, { connect: () => new OldHost([...items, other]) });
  try {
    const { total, threads } = await agent.request({ action: 'list' });
    assert.equal(total, items.length);
    assert.equal(threads[0].ready, true); assert.equal(threads[0].write, false);
    assert.equal((await agent.request({ action: 'models', id: items[110].id })).models.length, 1);
    await assert.rejects(agent.request({ action: 'models', id: other.id }), error => error.status === 404);
    assert.equal(writableDirectory(parse(cwd).root), false);
    if (process.platform === 'win32') {
      assert.ok(samePath(cwd, cwd.toLowerCase().replaceAll('\\', '/')));
      assert.ok(samePath(cwd, '\\\\?\\' + cwd));
      assert.equal(directory('\\\\fixture-server\\share'), null);
    }
  } finally { agent.close(); }
});

test('a personal workspace may only be selected from the configured directory set', async () => {
  const agent = makeAgent({}, { workspaces: [cwd, join(cwd, 'test')], connect: () => new OldHost([]) });
  try {
    const projects = await agent.request({ action: 'projects' });
    assert.equal(projects.projects.length, 2);
    await assert.rejects(agent.request({ action: 'send' },
      { project: 'unconfigured', text: 'example' }), error => error.status === 400);
    assert.ok(projects.projects.every(project => project.roots.every(root => !root.write)));
  } finally { agent.close(); }
});

test('a Codex message event cannot mutate a previously emitted compact snapshot', async () => {
  const thread = row('fixture', cwd), turnId = randomUUID();
  let writer;
  class Writer extends OldHost {
    async call(method, params) {
      if (method === 'thread/resume') return { thread, approvalPolicy: 'never',
        sandbox: { type: 'readOnly', networkAccess: false } };
      if (method === 'turn/start') { writer = this; return { turn: { id: turnId } }; }
      return super.call(method, params);
    }
  }
  const agent = makeAgent({ BRIDGE_WORKSPACE: cwd }, { connect: () => new Writer([thread]) });
  try {
    await agent.request({ action: 'send', id: thread.id }, { text: 'test' });
    const history = () => agent.request({ action: 'history', id: thread.id, compact: true });
    const append = delta => writer.emit('notification', 'item/agentMessage/delta',
      { threadId: thread.id, turnId, itemId: 'reply', delta });
    append('答');
    const first = await history();
    append('案');
    const second = await history();
    assert.equal(first.turns[0].messages.at(-1).text, '答');
    assert.deepEqual(phoneFrame(first, second), { type: 'delta', turnId, itemId: 'reply', offset: 1, text: '案' });
  } finally { agent.close(); }
});

test('a lost turn/start receipt cannot be mistaken for a safe-to-retry desktop lock', async () => {
  const thread = row('example', cwd);
  class Uncertain extends OldHost {
    async call(method, params) {
      if (method === 'thread/resume') return { thread, approvalPolicy: 'never',
        sandbox: { type: 'readOnly', networkAccess: false } };
      if (method === 'turn/start') throw new Error('writer lock error after submitting turn');
      return super.call(method, params);
    }
  }
  const agent = makeAgent({ BRIDGE_WORKSPACE: cwd }, { connect: () => new Uncertain([thread]) });
  try {
    await assert.rejects(agent.request({ action: 'send', id: thread.id }, { text: 'test' }),
      error => error.status === 502 && error.code === 'send_uncertain');
  } finally { agent.close(); }
});

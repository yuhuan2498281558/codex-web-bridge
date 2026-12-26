import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { testBridge } from './harness.mjs';
import { loopbackModel } from './loopback-model.mjs';
import { makeAgent } from '../agent.mjs';
import { Codex, resolveCodex } from '../rpc.mjs';
import { directory, samePath } from '../workspaces.mjs';

const folder = await mkdtemp(join(directory(tmpdir()), 'codex-bridge-fixture-'));
const home = join(folder, 'test-home'), workspace = join(folder, '项目 with spaces');
const efforts = [];
const model = await loopbackModel({ onCall: payload => efforts.push(payload.reasoning?.effort) });
let bridge, client;
try {
  await mkdir(home); await mkdir(workspace);
  process.env.CODEX_HOME = home;
  for (const name of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY']) delete process.env[name];
  await writeFile(join(home, 'config.toml'), [
    'model_provider = "local_fixture"', 'model = "gpt-5.4"', 'sandbox_mode = "read-only"',
    'approval_policy = "never"', 'check_for_update_on_startup = false',
    '[model_providers.local_fixture]', 'name = "Local test provider"',
    'base_url = "' + model.base + '"', 'wire_api = "responses"', 'requires_openai_auth = false',
    'supports_websockets = false', 'request_max_retries = 0', 'stream_max_retries = 0',
  ].join('\n'));
  const binary = resolveCodex(process.env.BRIDGE_CODEX);
  client = new Codex(binary, workspace);
  await client.initialize();
  assert.ok(samePath(client.codexHome, home), 'Requires isolated CODEX_HOME');
  const { config } = await client.call('config/read', { cwd: workspace, includeLayers: false });
  assert.equal(config.model_provider, 'local_fixture');
  assert.ok(config.model_providers?.local_fixture?.base_url === model.base);
  console.log('isolated Codex', client.version, '→ local Responses fixture');
  client.close();
  const agent = makeAgent({ BRIDGE_WORKSPACE: workspace, BRIDGE_CODEX: binary });
  bridge = await testBridge(agent);
  await bridge.login();
  const { api } = bridge;
  assert.equal((await api('threads')).total, 0);
  const projects = await api('projects');
  assert.equal(projects.projects.length, 1);
  const { id, turnId } = await api('threads', { text: '测试新建', project: projects.defaultProject, root: projects.defaultRoot });
  const path = 'threads/' + id;
  async function waitForTurn(wanted, status) {
    for (let i = 0; i < 60; i++) {
      const history = await api(path);
      const latest = history.turns.at(-1);
      if (latest?.id === wanted && latest.status === status) return history;
      if (latest?.status === 'failed') throw new Error('Local fixture turn failed (' + model.calls.length + ' local responses)');
      await delay(200);
    }
    throw new Error('Timed out waiting for ' + status);
  }
  const one = await waitForTurn(turnId, 'completed');
  assert.ok(one.turns.at(-1).messages.some(item => item.text.includes('第 1 条测试消息')));
  console.log('PASS new → completed, projected text');
  await delay(950);
  const next = await api(path + '/messages', { text: '测试接续' });
  assert.equal(next.id, id);
  const two = await waitForTurn(next.turnId, 'completed');
  assert.equal(two.turns.length, 2);
  assert.ok(two.turns.at(-1).messages.some(item => item.text.includes('第 2 条测试消息')));
  console.log('PASS resume → same thread, two durable turns');
  await delay(950);
  const third = await api(path + '/messages', { text: '测试中止' });
  await waitForTurn(third.turnId, 'inProgress');
  for (let i = 0; i < 25 && model.calls.length < 3; i++) await delay(100);
  await assert.rejects(api(path + '/stop', { turnId }), e => e.status === 409);
  await api(path + '/stop', { turnId: third.turnId });
  const stopped = await waitForTurn(third.turnId, 'interrupted');
  assert.equal(stopped.running, false);
  assert.equal(model.calls.length, 3);
  console.log('PASS stale stop rejected → precise interrupt, 3 local requests');
  await delay(950);
  const catalog = await api('models?thread=' + id);
  const selected = catalog.models.find(m => m.id === 'gpt-5.4' && m.efforts.includes('medium'))
    || catalog.models.find(m => m.efforts.includes('medium'));
  assert.ok(selected, 'Requires a model with configurable reasoning effort');
  const invalid = { text: '无效选项', effort: 'invalid' };
  for (const data of [invalid, { ...invalid, model: selected.id }]) {
    await assert.rejects(api(path + '/messages', data), e => e.status === 400 && e.code === 'model_unavailable');
  }
  assert.equal(model.calls.length, 3);
  const nextEffort = await api(path + '/messages', { text: '思考强度', model: selected.id, effort: 'medium' });
  await waitForTurn(nextEffort.turnId, 'completed');
  assert.equal(efforts.at(-1), 'medium');
  assert.equal(model.calls.at(-1).model, selected.id);
  console.log('PASS model and supported effort reached fixture, invalid effort never sent');
  await delay(950);

  // Simulate an idle desktop writer in the isolated home. A lock file
  // persists after exit, so observing the file alone is insufficient.
  client = new Codex(binary, workspace);
  await client.initialize();
  const desktop = await client.call('thread/resume', {
    threadId: id, cwd: workspace, excludeTurns: true, sandbox: 'read-only', approvalPolicy: 'never',
  });
  assert.equal(desktop.thread.status.type, 'idle');
  async function waitForWriter(wanted) {
    if (process.platform !== 'win32') return;
    for (let i = 0; i < 20; i++) {
      const view = await api(path);
      if (view.desktopAttached === wanted && !view.desktopRunning) return;
      await delay(150);
    }
    assert.fail('Incorrect desktop writer hint');
  }
  await waitForWriter(true);
  await assert.rejects(api(path + '/messages', { text: '原对话冲突' }),
    e => e.status === 409 && e.code === 'thread_busy');
  assert.equal(model.calls.length, 4);
  await delay(250);
  const copy = await api(path + '/messages', { text: '明确选择副本', fork: true });
  assert.ok(copy.forked && copy.id !== id);
  for (let i = 0; i < 50 && (await api('status')).runningThread; i++) await delay(150);
  const copyView = await api('threads/' + copy.id);
  assert.equal(copyView.turns.at(-1).status, 'completed');
  assert.ok(copyView.turns.some(t => t.messages.some(m => m.text === '思考强度')));
  assert.equal((await api(path)).turns.at(-1).id, nextEffort.turnId);
  assert.equal(model.calls.length, 5);
  client.close();
  await waitForWriter(false);
  await delay(950);
  const resumed = await api(path + '/messages', { text: '释放后继续' });
  assert.equal(resumed.id, id);
  const original = await waitForTurn(resumed.turnId, 'completed');
  assert.ok(!original.turns.some(t => t.messages.some(m => ['原对话冲突', '明确选择副本'].includes(m.text))));
  assert.equal(model.calls.length, 6);
  console.log('PASS idle desktop → busy with no send → explicit fork with context → released original resumes');

  // Codex may implement special modes locally and send a different reasoning
  // effort to the provider. The bridge must pass the catalog value to Codex.
  const capable = catalog.models.find(m => m.efforts.includes('persistent') && m.efforts.includes('ultra'));
  if (capable) {
    for (const effort of ['ultra', 'persistent']) {
      await delay(950);
      const before = model.calls.length;
      const turn = await api(path + '/messages', { text: '特殊档位测试', model: capable.id, effort });
      await waitForTurn(turn.turnId, 'completed');
      assert.ok(model.calls.length > before);
      console.log('PASS Codex accepted', effort, '→ loopback effort', efforts.at(-1));
    }
  } else console.log('SKIP special modes unavailable in this Codex catalog');
} finally {
  client?.close(); bridge?.close(); model.close();
  await delay(350);
  await rm(folder, { recursive: true, force: true, maxRetries: 4 });
}

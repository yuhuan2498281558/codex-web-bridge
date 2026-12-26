import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, unlink, rm } from 'node:fs/promises';
import { zstdCompressSync } from 'node:zlib';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { phoneControl } from '../phone/control.mjs';
import { loopbackModel } from '../test/loopback-model.mjs';
import { makeAgent } from '../agent.mjs';
import { Codex, resolveCodex } from '../rpc.mjs';
import { directory, samePath } from '../workspaces.mjs';

const folder = await mkdtemp(join(directory(process.cwd()), 'codex-phone-fixture-'));
const home = join(folder, 'test-home'), workspace = join(folder, '项目 with spaces');
const efforts = [];
const files=[
  {name:'示例图.png',image:true,buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')},
  {name:'项目说明.txt',image:false,buffer:Buffer.from('你好，手机工作台。')},
];
const received=[];
const model = await loopbackModel({ slowRound: 3, onCall: payload => {
  efforts.push(payload.reasoning?.effort);
  const input=payload.input?.findLast(i=>i.role==='user')?.content || [];
  const text=input.find?.(i=>i.type==='input_text' && i.text.includes('<codex_web_attachments>'))?.text;
  if (!text) return;
  const list=JSON.parse(text.split('<codex_web_attachments>\n')[1].split('\n')[0]);
  received.push({list, image:input.some(i=>i.type==='input_image' && i.image_url?.startsWith('data:image/')),
    ok:list.every((item,i)=>existsSync(item.path) && readFileSync(item.path).equals(files[i].buffer))});
} });
let agent, client;
try {
  await mkdir(home); await mkdir(workspace);
  process.env.CODEX_HOME = home;
  for (const name of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY']) delete process.env[name];
  await writeFile(join(home, 'config.toml'), [
    'model_provider = "local_fixture"', 'model = "gpt-5.4"', 'sandbox_mode = "read-only"',
    'approval_policy = "never"', 'check_for_update_on_startup = false',
    ...(process.platform==='win32' ? ['[windows]','sandbox = "elevated"'] : []),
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
  const {randomUUID}=await import('node:crypto');
  const {thread}=await client.call('thread/start',{cwd:workspace,approvalPolicy:'never',sandbox:'read-only'});
  const threadId=thread.id;
  const input=text=>[{type:'text',text,text_elements:[]}];

  await client.call('turn/start',{threadId,input:input('first')});
  for(let i=0;i<60;i++){await delay(200);if((await client.call('thread/read',{threadId})).thread.status.type==='idle')break}
  const phone = phoneControl({pollMs:200}), controller = new AbortController();
  agent = makeAgent({BRIDGE_WORKSPACE:workspace, BRIDGE_MODE:'all'}, {phone});
  const call=(action,data,attachments)=>agent.request({id:threadId,action,signal: controller.signal,attachments},data);
  const listed=await call('list');
  assert.equal(listed.threads.length,1);
  assert.equal((await call('history')).thread.id,threadId);
  await assert.rejects(call('send',{text:'not selected'}),e=>e.code==='grant_required');
  const scoped=await call('scope',{});
  assert.equal(scoped.access,'read-only');
  const select=()=>call('select',{confirm:threadId,access:scoped.access});
  await select();
  const ready=async fn=>{for(let i=0;i<95;i++){if(await fn())return; await delay(150)} throw Error('timeout: '+JSON.stringify(phone.detail(threadId)))};
  if (process.platform==='win32') {
    await assert.rejects(call('send',{text:'blocked'}),e=>e.code==='thread_busy');
    const wait = {confirm:threadId,text:'cancel this',requestId:randomUUID()};
    await call('wait',wait);
    await delay(600);
    assert.equal(phone.detail(threadId).delivery.phase,'waiting');
    assert.equal(model.calls.length,1);
    assert.equal((await client.call('thread/queue/list',{threadId})).data.length,0);
    await call('cancel',{requestId:wait.requestId});
    assert.equal(phone.detail(threadId).delivery,undefined);
    console.log('PASS idle lock → no native queue, cancel wait, no model use');
  }
  const copy=await call('fork',{confirm:threadId,text:'copy test'},files);
  assert.ok(copy.forked && copy.id!==threadId && copy.sandbox==='readOnly');
  assert.equal(phone.current(),copy.id);
  await ready(async()=>!(await agent.request({action:'history',id:copy.id})).running);
  assert.equal(model.calls.length,2);
  assert.ok(received[0]?.ok && received[0].image,'copy receives native image and two readable temporary files');
  assert.equal((await client.call('thread/turns/list',{threadId})).data.length,1);
  await delay(850);
  console.log('PASS explicit read-only copy ran immediately, original unchanged');
  let turnId;
  if (process.argv.includes('--compressed')) {
    client.close();
    await delay(2000);
    assert.ok(thread.path.startsWith(home) && thread.path.endsWith('.jsonl'));
    await writeFile(thread.path+'.zst',zstdCompressSync(await readFile(thread.path)));
    await unlink(thread.path);
    await select();
    const result=await call('send',{text:'resume compressed history'});
    assert.equal(result.id,threadId);
    turnId=result.turnId;
    console.log('PASS compressed history resumed on original thread');
  } else {
    await select();
    const wait={confirm:threadId,text:'continue original',requestId:randomUUID()};
    await call('wait',wait,files);
    assert.equal(phone.waitingThread(),threadId);
    assert.deepEqual(phone.detail(threadId).delivery.files,files.map(f=>f.name));
    client.close();
    await ready(()=>phone.detail(threadId).delivery?.phase==='sent');
    assert.equal(phone.waitingThread(),null);
    turnId=phone.detail(threadId).delivery.turnId;
    console.log('PASS background wait → released original started once with no open browser');
  }
  await ready(()=>model.calls.length===3);
  assert.equal((await call('history')).running,true);
  assert.equal((await call('history')).running,true);
  await assert.rejects(call('stop',{turnId:'wrong'}),e=>e.status===409);
  const steered=await call('steer',{turnId,text:'update'},[files[1]]);
  assert.ok(steered.steered);
  await call('stop',{turnId});
  await delay(1500);
  const history=await call('history');
  assert.equal(history.running,false);
  console.log('same thread, live, steer, stale-turn guard, interrupt OK',history.turns.at(-1).status);
  assert.equal(history.turns.at(-1).status,'interrupted');
  assert.equal(model.calls.length,3);
  await call('release',{});
  await assert.rejects(call('send',{text:'revoked'}),e=>e.code==='grant_required');
  console.log('selection guard OK, loopback calls',model.calls.length);
  const catalog=await agent.request({action:'projects'});
  const project=catalog.defaultProject,root=catalog.defaultRoot;
  const created=await agent.request({action:'create',signal:controller.signal,attachments:files},{
    project,root,confirm:project+'/'+root,access:'read-only',text:'mobile new chat',
  });
  assert.ok(created.id!==threadId && created.id!==copy.id);
  assert.equal(phone.current(),created.id);
  assert.equal(created.sandbox,'readOnly');
  const latest=async()=>agent.request({action:'history',id:created.id});
  await ready(async()=>!(await latest()).running);
  assert.equal(model.calls.length,4);
  const receivedCount=process.argv.includes('--compressed')?2:3;
  assert.equal(received.length,receivedCount);
  assert.ok(received.every(r=>r.image && r.ok));
  assert.deepEqual((await latest()).turns[0].messages[0].files,files.map(f=>f.name));
  assert.ok(!JSON.stringify(await latest()).includes('codex-web-input-'));
  assert.equal((await latest()).turns[0].messages[0].text,'mobile new chat');
  console.log('PASS new mobile thread, explicit project, current grant, isolated first turn');
  await delay(1300);
  assert.ok(received.every(r=>r.list.every(f=>!existsSync(f.path))));
  assert.deepEqual((await latest()).turns[0].messages[0].files,files.map(f=>f.name));
  console.log('PASS native image, document bytes, original names, clean history and staged file cleanup');
  const writable=await agent.request({action:'create',signal:controller.signal},{
    project,root,confirm:project+'/'+root,access:'workspace-write',text:'mobile project chat',
  });
  assert.equal(writable.sandbox,'workspaceWrite');
  assert.equal(phone.current(),writable.id);
  assert.notEqual(writable.id,created.id);
  await ready(async()=>!(await agent.request({action:'history',id:writable.id})).running);
  assert.equal(model.calls.length,5);
  console.log('PASS explicitly selected project-write sandbox, isolated model and directory');
}finally{
 agent?.close();client?.close();model.close();
 await delay(400);await rm(folder,{recursive:true,force:true,maxRetries:5});
}

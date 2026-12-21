// End-to-end: stream saved desktop progress and partial web replies through the authenticated proxy.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Codex } from '../rpc.mjs';

const [binary, loginPath] = process.argv.slice(2);
const cwd = process.cwd(), child = [], ids = new Set();
const feeds = new Set();
const desktop = new Codex(binary, cwd);
let base, password;
async function openPort() {
  const s = createServer();
  s.listen(0,'127.0.0.1');
  await once(s,'listening');
  const port=s.address().port;
  await new Promise(resolve=>s.close(resolve));
  return port;
}
async function getRequest(path, params={}) {
  const headers = { Authorization:'Basic '+Buffer.from('bridge:'+password).toString('base64'), 'X-Chat-Bridge':'1' };
  if (params.body) Object.assign(headers,{Origin:base.origin,'Content-Type':'application/json'});
  return fetch(new URL('api/'+path,base),{...params,headers});
}
async function feed(id) {
  const controller = new AbortController();
  feeds.add(controller);
  const response = await getRequest('threads/'+id+'/live',{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(45000)])});
  assert.equal(response.status,200,response.status === 200 ? '' : await response.text());
  assert.match(response.headers.get('content-type'),/ndjson/);
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let buffer = '';
  return { close(){ controller.abort(); feeds.delete(controller); },
    async until(predicate) {
      while (true) {
        const bound = buffer.indexOf('\n');
        if (bound === -1) {
          const {value,done} = await reader.read();
          if (done) throw new Error('Stream closed before expected frame');
          buffer+=decoder.decode(value,{stream:true});
          continue;
        }
        const frame = JSON.parse(buffer.slice(0,bound));
        buffer=buffer.slice(bound+1);
        if (frame.type === 'snapshot' && predicate(frame,frame.turns.at(-1))) return frame;
      }
    } };
}
try {
  if(loginPath){
    const f=await readFile(loginPath,'utf8');
    base=new URL(f.match(/^地址：(.+)$/m)[1]); password=f.match(/^密码：(.+)$/m)[1];
  }else{
    const [a,w]=[await openPort(),await openPort()];
    password=randomBytes(30).toString('hex');
    base=new URL('http://127.0.0.1:'+w+'/');
    const env={...process.env,BRIDGE_WORKSPACE:cwd,BRIDGE_CODEX:binary,BRIDGE_SANDBOX:'read-only',
      BRIDGE_MODE:'all',BRIDGE_AGENT_PORT:a,BRIDGE_WEB_PORT:w,BRIDGE_ORIGIN:base.origin,
      BRIDGE_WEB_PASSWORD:password,BRIDGE_LINK_KEY:randomBytes(30).toString('hex')};
    for(const role of ['agent','web']){
      const proc=spawn(process.execPath,['bridge.mjs',role],{cwd,env,stdio:['ignore','pipe','inherit']});
      child.push(proc);
      await once(proc.stdout,'data');
    }
  }
  const denied=await fetch(new URL('api/threads/01900000-0000-7000-8000-000000000001/live',base));
  assert.equal(denied.status,401);
  await desktop.initialize();
  const {thread}=await desktop.call('thread/start',{cwd,sandbox:'read-only',approvalPolicy:'never'});
  ids.add(thread.id);
  const {turn}=await desktop.call('turn/start',{threadId:thread.id,input:[{type:'text',text:
    '实时同步验证：先向用户发送一条简短的阶段性说明，再用本机命令 sleep 12，最后回复完成。不读写文件或联网。',text_elements:[]}]});
  for(let i=0;i<24;i++){
    const r=await getRequest('threads/'+thread.id);
    if(r.ok) break;
    await sleep(220);
  }
  const local=await feed(thread.id);
  const step=await local.until((frame,last)=>frame.desktopRunning && last?.id===turn.id &&
    last.messages.some(item=>item.role==='activity'||item.role==='assistant'));
  assert.equal(step.running,false);
  assert.ok(step.turns.at(-1).messages.every(m=>['user','assistant','activity'].includes(m.role)));
  console.log('Desktop progress arrived before the turn finished, without including private item types');
  await desktop.call('turn/interrupt',{threadId:thread.id,turnId:turn.id});
  await local.until((frame,last)=>!frame.desktopRunning && last?.id===turn.id && last.status==='interrupted');
  local.close();

  const sent=await getRequest('threads',{method:'POST',body:JSON.stringify({text:
    '实时同步验证：只用中文连贯写一段约 650 字的虚构海边散文，不要调用工具。'})});
  assert.equal(sent.status,200,sent.status===200?'':await sent.text());
  const webId=(await sent.json()).id;
  ids.add(webId);
  const web=await feed(webId);
  await web.until((frame,last)=>frame.running && last?.status==='inProgress' &&
    last.messages.some(item=>item.role==='assistant' && item.text.length>5));
  await web.until((frame,last)=>!frame.running && last?.status==='completed');
  web.close();
  console.log('Web-generated text streamed before completion; stream also delivered the final state');
}finally{
  for(const controller of feeds) controller.abort();
  for(const proc of child)proc.kill();
  if(!desktop.closed){const ended=once(desktop,'closed');desktop.close();await ended;}
  if(ids.size){
    await sleep(1200);
    const clean=new Codex(binary,cwd);
    try{
      await clean.initialize();
      for(const threadId of ids){await clean.call('thread/archive',{threadId});await clean.call('thread/delete',{threadId});}
    }finally{clean.close();}
  }
}

import { once } from 'node:events';
import { createServer } from 'node:net';
import { randomUUID, generateKeyPairSync, sign, createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { devices } from '../phone/devices.mjs';
import { phoneServers } from '../phone/server.mjs';
import { phoneRelay, probeRelay } from '../phone/relay.mjs';
import { mkdtemp,mkdir,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {join} from 'node:path';
import {zstdCompressSync} from 'node:zlib';
import {phoneControl, verifyPolicy, savedPolicy} from '../phone/control.mjs';

const key = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });
const spki = pair => pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const signed = (pair, message) => {
  const payload = JSON.stringify(message);
  const signature = sign('sha256', Buffer.from(payload), {key:pair.privateKey, dsaEncoding:'ieee-p1363'}).toString('base64');
  return {payload,signature};
};

test('phone relay accepts only the configured HTTPS host and a single loopback tunnel', () => {
  const settings={origin:'https://phone.example.com:35445/',sshConfig:join(tmpdir(),'phone.conf'),sshHost:'codex-phone'};
  const host='hostname phone.example.com\r\n';
  const {address,args}=phoneRelay(settings,probe=>{
    assert.deepEqual(probe.slice(0,3),['-G','-F',settings.sshConfig]);
    assert.equal(probe.at(-1),settings.sshHost);
    return host;
  });
  assert.equal(address,'https://phone.example.com:35445');
  assert.ok(args.includes('StrictHostKeyChecking=yes') && args.includes('ForwardAgent=no'));
  assert.deepEqual(args.slice(-3),['-R','127.0.0.1:18747:127.0.0.1:18747','codex-phone']);
  assert.equal(phoneRelay({...settings,remotePort:19111},()=>host).args.at(-2),'127.0.0.1:19111:127.0.0.1:18747');
  for (const options of [{sshHost:'-V'},{sshConfig:'relative'},{origin:'http://localhost'},{origin:'https://example.com/path'},
    ...[22,18746,99999,18747.1,'18747:localhost:22'].map(remotePort=>({remotePort}))]) {
    let inspected=false;
    assert.throws(()=>phoneRelay({...settings,...options},()=>{inspected=true;return host;}));
    assert.equal(inspected,false);
  }
  assert.throws(()=>phoneRelay(settings,()=> 'hostname other.example.com\n'), /VMR/);
  for (const item of ['remoteforward','localforward','dynamicforward','proxycommand','proxyjump','remotecommand','controlpath']) {
    assert.throws(()=>phoneRelay(settings,()=>host+item+' extra\n'), /VMR/);
  }
});

test('remote checks compare the gateway boot identity, with no credentials or redirects', async () => {
  const origin = 'https://phone.example.com:35445';
  const request = async (url, options) => {
    assert.equal(url, origin + '/hello');
    assert.equal(options.body, '{}');
    assert.equal(options.redirect, 'error');
    return Response.json({epoch:'pc1'});
  };
  assert.equal(await probeRelay(origin, 'pc1', request), 'online');
  assert.equal(await probeRelay(origin, 'pc2', request), 'mismatch');
  assert.equal(await probeRelay(origin, 'pc1', async()=>new Response('offline',{status:503})), 'offline');
  assert.equal(await probeRelay(origin, 'pc1', async()=>{throw Error('network')}), 'offline');
});

test('one device per slot, short-lived code, explicit local approval, request binding and revocation', () => {
  let time = Date.now();
  const origin = 'https://example.com:35445';
  const auth = devices({origin,onReset(){},now:()=>time});
  const pc = (action,fingerprint) => auth.admin({action,fingerprint});
  const pair = key(), other = key();
  const enroll = code => auth.pair({code,spki:spki(pair)});
  const expired = pc('invite').code;
  time += 301000;
  assert.throws(()=>enroll(expired));
  const invalidated = pc('invite').code;
  for (let i=0;i<5;i++) assert.throws(()=>enroll('bad'));
  assert.throws(()=>enroll(invalidated));
  const code = pc('invite').code;
  const {pending}=enroll(code);
  assert.throws(()=>enroll(code));
  assert.throws(()=>pc('accept','wrong'));
  const message = {origin,epoch:auth.hello().epoch,time,nonce:randomUUID(),path:'projects'};
  const valid = signed(pair,message);
  assert.throws(()=>auth.authenticate(valid));
  pc('accept',pending);
  assert.throws(()=>pc('invite'));
  assert.throws(()=>auth.authenticate(signed(other,message)));
  assert.throws(()=>auth.authenticate({...valid,payload:valid.payload.replace('projects','status')}));
  assert.throws(()=>auth.authenticate(signed(pair,{...message,origin:'https://example.com'})));
  assert.throws(()=>auth.authenticate(signed(pair,{...message,time:time-61000})));
  const {signal} = auth.authenticate(valid);
  assert.throws(()=>auth.authenticate(valid));
  pc('reset');
  assert.ok(signal.aborted);
  assert.throws(()=>auth.authenticate(signed(pair,{...message,nonce:randomUUID()})));
});

test('legacy phone and independently approved web key survive restart and revoke separately', async t => {
  const dir=await mkdtemp(join(tmpdir(),'paired-devices-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const origin='https://example.com', file=join(dir,'device.spki'), mobile=key(), web=key();
  await writeFile(file,spki(mobile));
  const open=()=>devices({origin,file,onReset(){}});
  let auth=open();
  const check=pair=>auth.authenticate(signed(pair,{origin,epoch:auth.hello().epoch,time:Date.now(),nonce:randomUUID(),path:'check'}));
  const pc=(action,slot='web',fingerprint)=>auth.admin({action,slot,fingerprint});
  assert.ok(check(mobile)); assert.throws(()=>check(web));
  const {code}=pc('invite');
  assert.equal(pc('status','phone').code,undefined);
  assert.throws(()=>auth.pair({code,spki:spki(mobile)}));
  const {pending}=auth.pair({code,spki:spki(web)});
  assert.throws(()=>check(web));
  assert.throws(()=>pc('accept','phone',pending));
  pc('accept','web',pending);
  auth=open();
  const a=check(mobile), b=check(web);
  assert.notEqual(a.signal,b.signal);
  assert.throws(()=>pc('reset','web','wrong'));
  pc('reset','web',pending);
  assert.ok(b.signal.aborted && !a.signal.aborted);
  assert.throws(()=>check(web)); assert.ok(check(mobile));
  auth=open();
  assert.ok(check(mobile)); assert.throws(()=>check(web));
  assert.throws(()=>pc('invite','unknown'));
});

async function free() {
  const net = createServer().listen(0,'127.0.0.1');
  await once(net,'listening');
  const addr = 'http://127.0.0.1:' + net.address().port;
  net.close(); await once(net,'close');
  return addr;
}
test('phone HTTP gates projects, archive, history, stream and controls separately from PC admin',async t=>{
  const address = await free(), localAddress = await free();
  const phone = phoneControl(), id=randomUUID(), seen=[], received=[];
  let sample = null, link='online';
  const projects = Array.from({length:128},(_,i)=>({name:'fixture '+i}));
  const agent={async request(r,d){
    seen.push(r.action);
    if (r.attachments) received.push(r.attachments);
    if(r.action==='projects')return {projects};
    if(r.action==='history')return sample || {turns:[],running:false};
    if(r.action==='list')return {archived:r.archived};
    if(r.action==='send')return {id:r.id};
    if(r.action==='create')return {id:randomUUID(),turnId:randomUUID()};
    if(r.action==='output')return {name:'report.html',bytes:Buffer.from('example')};
    throw Error('internal');
  }};
  const {admin,gateway}=phoneServers({agent,phone,address,localAddress,linkState:()=>link});
  for(const [server,addr] of [[admin,localAddress],[gateway,address]]){
    server.listen(Number(new URL(addr).port),'127.0.0.1');
    await once(server,'listening');
    t.after(()=>{server.closeAllConnections();server.close()});
  }
  const post=(addr,path,data,origin=addr)=>fetch(addr+path,{method:'POST',headers:{Origin:origin,
    'Content-Type':'application/json','X-Codex-Phone':'1'},body:JSON.stringify(data)});
  const pc = async (action,fingerprint)=>(await post(localAddress,'/device',{action,fingerprint})).json();
  const pair=key(), {epoch}=await (await post(address,'/hello',{})).json();
  const request=(path,data)=>post(address,'/rpc',signed(pair,{epoch,origin:address,time:Date.now(),nonce:randomUUID(),path,data}));
  assert.doesNotMatch(await (await fetch(address)).text(),/fixture 1|admin\.js/);
  assert.equal((await fetch(address+'/api/projects')).status,403);
  assert.equal((await post(address,'/device',{action:'invite'})).status,404);
  assert.equal((await post(localAddress,'/device',{action:'invite'},address)).status,403);
  assert.equal((await fetch(address+'/entry.svg')).status,403);
  const qr=await (await fetch(localAddress+'/entry.svg')).text();
  assert.match(qr,/^<svg /);
  link='mismatch';
  assert.equal((await post(localAddress,'/device',{action:'invite'})).status,409);
  link='online';
  const {code}=await pc('invite');
  assert.equal(await (await fetch(localAddress+'/entry.svg')).text(),qr);
  const {pending}=await (await post(address,'/pair',{code,spki:spki(pair)})).json();
  const output='threads/'+id+'/output', ref={key:'a'.repeat(32)};
  assert.equal((await request(output,ref)).status,401);
  for(const action of ['projects','threads?archived=1','threads/'+id,'threads/'+id+'/live']) assert.equal((await request(action)).status,401);
  assert.equal(seen.length,0);
  await pc('accept',pending);
  const response=await request('projects');
  assert.equal(response.headers.get('set-cookie'),null);
  assert.deepEqual((await response.json()).projects,projects);
  assert.equal((await (await request('threads?archived=1')).json()).archived,true);
  assert.equal((await (await request('threads/'+id)).json()).controlled,null);
  const path='threads/'+id+'/live';
  const make=text=>({running:true,desktopAttached:false,desktopRunning:false,
    turns:[{id:'active',status:'inProgress',messages:[{role:'assistant',id:'answer',text}]}]});
  sample=make('文字');
  const start=()=>post(address,'/rpc',signed(pair,{epoch,origin:address,time:Date.now(),nonce:randomUUID(),path,stream:'delta-v1'}));
  const subscribe=async response=>{
    const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer='';
    return {async next(){
      while(!buffer.includes('\n')) {
        const {value,done}=await reader.read();
        assert.ok(!done); buffer+=value;
      }
      const end=buffer.indexOf('\n'), frame=JSON.parse(buffer.slice(0,end));
      buffer=buffer.slice(end+1);
      return frame;
    },close:()=>reader.cancel()};
  };
  const signedFeed=await subscribe(await start()), legacyFeed=await subscribe(await request(path));
  assert.equal((await signedFeed.next()).type,'snapshot');
  assert.equal((await legacyFeed.next()).type,'snapshot');
  sample=make('文字📱');
  assert.deepEqual(await signedFeed.next(),{type:'delta',turnId:'active',itemId:'answer',offset:2,text:'📱'});
  assert.equal((await legacyFeed.next()).type,'snapshot');
  await signedFeed.close(); await legacyFeed.close();
  const resumed=await subscribe(await start());
  assert.deepEqual(await resumed.next(),{type:'snapshot',...sample});
  sample={...sample,running:false,turns:[{...sample.turns[0],status:'completed'}]};
  assert.deepEqual(await resumed.next(),{type:'snapshot',...sample});
  await resumed.close();
  sample=null;
  const stream=await request('threads/'+id+'/live');
  const reader=stream.body.getReader();
  assert.match(Buffer.from((await reader.read()).value).toString(),/snapshot/);
  for (const path of ['threads','threads/'+id+'/download','threads/'+id+'/edit','threads/'+id+'/messages']) {
    assert.equal((await request(path,{fork:true})).status,403);
  }
  const data={requestId:randomUUID(),text:'one'};
  for(let i=0;i<2;i++)assert.ok((await request('threads/'+id+'/messages',data)).ok);
  assert.equal(seen.filter(a=>a==='send').length,1);
  const create={project:'p',root:'r',confirm:'p/r',access:'read-only',text:'start',requestId:randomUUID()};
  assert.equal((await request('threads',{...create,confirm:'p/x'})).status,403);
  const created=await (await request('threads',create)).json();
  assert.ok(created.turnId);
  assert.deepEqual(await (await request('threads',create)).json(),created);
  assert.equal(seen.filter(a=>a==='create').length,1);
  assert.equal((await request(output,{...ref,path:'other.html'})).status,400);
  const file=await request(output,ref);
  assert.equal(file.headers.get('content-type'),'application/octet-stream');
  assert.match(file.headers.get('content-disposition'),/^attachment/);
  assert.equal(await file.text(),'example');
  const bytes=Buffer.from('一二三四五六'.repeat(8000));
  const digest=buffer=>createHash('sha256').update(buffer).digest('hex');
  const manifest={name:'参考文档.txt',size:bytes.length,sha256:digest(bytes)};
  const sent={requestId:randomUUID(),text:'文档',attachments:[manifest]};
  const upload=(data=sent,buffer=bytes,path='threads/'+id+'/messages',device=pair)=>{
    const envelope=signed(device,{epoch,origin:address,time:Date.now(),nonce:randomUUID(),path,data});
    return fetch(address+'/rpc',{method:'POST',headers:{Origin:address,'X-Codex-Phone':'1','Content-Type':'application/octet-stream'},
      body:Buffer.concat([Buffer.from(JSON.stringify(envelope)+'\n'),buffer])});
  };
  assert.equal((await request('threads/'+id+'/messages',sent)).status,400);
  assert.equal((await upload(sent,bytes,'threads/'+id+'/output')).status,400);
  assert.equal((await upload(sent,bytes,undefined,key())).status,401);
  assert.equal((await upload(sent,bytes.subarray(1))).status,400);
  assert.equal((await upload(sent,Buffer.alloc(bytes.length))).status,400);
  for (const name of ['../doc.txt','C:\\foo.txt','doc.exe','file.png','a\u202Etxt.md']) {
    assert.equal((await upload({...sent,attachments:[{...manifest,name}]})).status,400);
  }
  assert.equal((await upload({...sent,attachments:Array(7).fill(manifest)})).status,413);
  assert.equal((await upload({...sent,attachments:[{...manifest,size:16777217}]})).status,413);
  assert.equal(received.length,0);
  assert.ok((await upload()).ok);
  assert.ok((await upload()).ok);
  assert.equal(received.length,1);
  assert.equal(received[0][0].name,manifest.name);
  assert.deepEqual(received[0][0].buffer,bytes);
  assert.equal((await upload({...sent,attachments:[{...manifest,name:'另一个.txt'}]})).status,409);
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  const mixed={...sent,requestId:randomUUID(),attachments:[manifest,{name:'图片.png',size:png.length,sha256:digest(png)}]};
  assert.equal((await upload(mixed,Buffer.concat([png,bytes]))).status,400);
  assert.equal((await upload(mixed,Buffer.concat([bytes,png]))).status,200);
  assert.equal(received.length,2);
  assert.deepEqual(received[1].map(file=>[file.name,file.image]),[['参考文档.txt',false],['图片.png',true]]);
  assert.deepEqual(received[1][0].buffer,bytes);
  assert.deepEqual(received[1][1].buffer,png);
  await pc('reset');
  assert.equal((await upload()).status,401);
  assert.equal((await request(output,ref)).status,401);
  assert.equal((await reader.read()).done,true);
  assert.equal((await request('projects')).status,401);
});

test('selection is exclusive, bound to project and cwd and cannot set permissions or fork',async ()=>{
  const phone=phoneControl(), a=randomUUID(),b=randomUUID(), controller=new AbortController();
  let projectId='one', submitted;
  const call=(id,action,data={})=>phone.control({id,signal:controller.signal,action},data,{
    chooseWorkspace:async()=>({cwd:process.cwd(),thread:{id,projectId}}),
    home:()=>process.cwd(),read:async()=>{throw Error('fixture')},
    hasLocalWriter:async()=>false,send:async(id,d)=>{submitted=d;return {id}}
  });
  await assert.rejects(call(a,'send',{text:'no'}));
  await assert.rejects(call(a,'select',{confirm:b,access:'copy-only'}));
  await call(a,'select',{confirm:a,access:'copy-only'});
  const other=new AbortController();
  assert.equal(phone.current(other.signal),null);
  assert.deepEqual(phone.detail(a,other.signal),{});
  await assert.rejects(phone.control({id:a,signal:other.signal,action:'fork'},{text:'other',confirm:a},{}),
    e=>e.code==='grant_required');
  await phone.control({id:a,signal:other.signal,action:'release'},{},{});
  phone.reset(other.signal);
  assert.equal(phone.current(controller.signal),a);
  await assert.rejects(phone.control({id:a,signal:other.signal,action:'select'},{confirm:a,access:'copy-only'},{
    job:{owner:controller.signal}, chooseWorkspace:async()=>({cwd:process.cwd(),thread:{id:a,projectId}}),
    home:()=>process.cwd(), read:async()=>{throw Error('fixture')},
  }),e=>e.code==='bridge_busy');
  await assert.rejects(call(b,'queue',{text:'no'}));
  await assert.rejects(call(a,'stop',{turnId:a}));
  await assert.rejects(call(a,'send',{text:'ok',sandbox:'dangerFullAccess',fork:true,project:'another'}));
  await assert.rejects(call(a,'fork',{text:'no',confirm:b}));
  assert.equal(submitted,undefined);
  projectId='two';
  await assert.rejects(call(a,'send',{text:'no'}));
  await call(b,'select',{confirm:b,access:'copy-only'});
  await assert.rejects(call(a,'send',{text:'no'}));
  controller.abort();
  await assert.rejects(call(b,'send',{text:'no'}));
});

test('resume refuses expanded file, network and approval permissions',()=>{
  const saved={sandbox:{type:'read-only'},approval:'on-request'};
  const cwd=process.cwd(),result={cwd,approvalPolicy:'on-request',sandbox:{type:'readOnly',networkAccess:false}};
  verifyPolicy(saved,result,cwd);
  for(const change of [{sandbox:{type:'workspaceWrite'}},{sandbox:{type:'readOnly',networkAccess:true}},
    {approvalPolicy:'never'},{sandbox:{type:'dangerFullAccess'}},{cwd:cwd+'/other'}]) {
    assert.throws(()=>verifyPolicy(saved,{...result,...change},cwd),e=>e.code==='sandbox_mismatch');
  }
});


test('compressed and plain histories require a current grant and exact native policy', async t=>{
  const home=await mkdtemp(join(tmpdir(),'phone-policy-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  await mkdir(join(home,'sessions'));
  const cwd=process.cwd(),id=randomUUID(), turnId=randomUUID();
  const thread={cwd,id,path:join(home,'sessions','rollout-'+id+'.jsonl')};
  const record=JSON.stringify({timestamp:'2026-12-24',ordinal:7,type:'turn_context',payload:{
    cwd,turn_id:turnId,approval_policy:'never',approvals_reviewer:'user',
    sandbox_policy:{type:'danger-full-access'},permission_profile:{type:'disabled'}
  }})+'\n';
  await writeFile(thread.path+'.zst',zstdCompressSync(Buffer.from(record)));
  const saved=await savedPolicy(home,thread,cwd);
  await writeFile(thread.path,record);
  assert.deepEqual(await savedPolicy(home,thread,cwd),saved);
  const opened={cwd,sandbox:{type:'dangerFullAccess'},approvalPolicy:'never',approvalsReviewer:'user'};
  assert.throws(()=>verifyPolicy(saved,opened,cwd));
  assert.throws(()=>verifyPolicy(saved,{...opened,approvalPolicy:'on-request'},cwd,true));
  verifyPolicy(saved,opened,cwd,true);
  const controller = new AbortController(),phone=phoneControl({pollMs:10});
  let hits=0;
  const io={home:()=>home,chooseWorkspace:async()=>({cwd,thread}),read:async method=>
    method==='thread/read'?{thread}:{data:[{id:turnId}]},hasLocalWriter:async()=>false,send:async()=>{hits++;throw Error('unknown')}};
  const call=(action,data={})=>phone.control({id,action,signal:controller.signal},data,io);
  const {access}=await call('scope');
  assert.equal(access,'danger-full-access');
  await assert.rejects(call('select',{confirm:id,access:'read-only'}));
  await call('select',{confirm:id,access});
  const params={confirm:id,requestId:randomUUID(),text:'wait'};
  await call('wait',params);
  await new Promise(r=>setTimeout(r,80));
  assert.equal(hits,1);
  assert.equal(phone.detail(id).delivery.phase,'failed');
  await call('wait',{...params,requestId:randomUUID()});
  controller.abort();
  await new Promise(r=>setTimeout(r,40));
  assert.equal(hits,1);
  assert.equal(phone.current(),null);
});

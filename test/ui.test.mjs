import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM, VirtualConsole } from 'jsdom';
import { loadAssets } from '../web-common.mjs';

// Exercise the shipped DOM and handlers with synthetic data. There is no
// network, browser profile, real Codex home or model in this test.
async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail('Timed out: ' + predicate);
}
const user = (text, id = randomUUID()) => ({ role: 'user', id, text });
const reply = (text, id = randomUUID()) => ({ role: 'assistant', id, text });
const command = (number, failed = false) => ({ role: 'activity', id: 'cmd-' + number,
  kind: 'command', failed, text: failed ? '本机命令 · 退出码 1' : '本机命令 · 已完成' });
const modelList = [
  { id: 'alpha', label: 'Alpha', efforts: ['low', 'medium', 'high'], defaultEffort: 'low' },
  { id: 'beta', label: 'Beta', efforts: ['medium', 'high'], defaultEffort: 'medium' },
  { id: 'plain', label: 'Plain' },
];

const astra = {
  id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', defaultEffort: 'low',
  efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
};

async function setup(t, { keyMode = false, mobile = false, busy = false, turns = [], reduced = false, live, reject,
  models = modelList, effort, handset = false, canWrite = false, visualHeight, rotateBeforePairing = false, projectGate,
  extraProjects = [] } = {}) {
  const assets = loadAssets({ keyMode });
  const source = name => assets.get(name).bytes.toString();
  const markup = keyMode ? source('/').replace('<head>', '<head><meta name="bridge-view" content="demo">') :
    handset ? source('/').replace(/<!-- private-only -->[\s\S]*?<!-- \/private-only -->/g,'') : source('/');
  const errors = [], animations = [], requests = [], uploads = [], console = new VirtualConsole();
  console.on('jsdomError', error => errors.push(error.message));
  const dom = new JSDOM(markup, { url: 'https://test.invalid/', runScripts: 'outside-only', pretendToBeVisual: true,
    virtualConsole: console });
  const { window } = dom;
  t.after(() => { window.close(); assert.deepEqual(errors, []); });
  const { document: doc } = window;
  if (visualHeight) window.visualViewport=Object.assign(new window.EventTarget(),{height:visualHeight,offsetTop:0,scale:1});
  if (live) window.TextDecoder = TextDecoder;
  const el = id => doc.getElementById(id);
  const layout = Object.assign(new window.EventTarget(),{matches:mobile});
  window.matchMedia = query => query.includes('reduced-motion') ? {matches:reduced} : layout;
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new window.Event('close')); };
  window.HTMLElement.prototype.animate = function (frames, options) { animations.push({ frames, options }); };
  // Mock geometry only where the UI needs it for wrapping and menu placement.
  window.HTMLElement.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [{}]; };
  const width = mobile ? 320 : 1440;
  Object.defineProperties(el('prompt'), {
    clientHeight: { get: () => 24 },
    scrollHeight: { get: () => el('prompt').value.includes('\n') || el('prompt').value.length > 45 ? 48 : 24 },
  });
  Object.defineProperties(el('model-options'), { offsetWidth: { value: 280 }, scrollHeight: { value: 130 } });
  el('model').getBoundingClientRect = () => {
    const top = el('codex').classList.contains('home') ? 345 : 684;
    return { top, bottom: top + 36, right: width - 64 };
  };
  el('codex').getBoundingClientRect = () => ({ top: 52, bottom: 750 });
  const project = { id: 'project', kind: 'project', name: '示例项目', roots: [{ id: 'root', label: '示例目录', ready: true, canCreateWritable:canWrite }] };
  const thread = { id: randomUUID(), title: '测试聊天', model: models[0].id, project: 'project', projectName: project.name,
    workspace: '示例目录', ready: true };
  const page = { desktopAttached: busy, desktopRunning: false, running: false, turns, thread };
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
  window.fetch = async (url, options) => {
    const path = url.pathname.slice(5);
    if (path === 'status') return json({ online: true, keyMode, paired: true, demo: keyMode,
      account: 'test', provider: '演示', platform: 'Windows' });
    if (path === 'projects') return json({ projects: keyMode ? [] : [project, ...extraProjects], defaultProject: 'project', defaultRoot: 'root' });
    if (path === 'models') return json({ current: thread.model, effort,
      models: keyMode ? models.map(({ id, label }) => ({ id, label })) : models });
    if (path.endsWith('/live')) return live ? live(page) : json({}, 404);
    if (options.method === 'POST' && (path === 'threads' || path.endsWith('/messages'))) {
      const body = JSON.parse(options.body);
      requests.push(body);
      if (reject) return reject(body, json);
      if (page.desktopAttached && !body.fork) return json({ code: 'thread_busy', error: '原对话被占用' }, 409);
      if (body.fork || path === 'threads') thread.id = randomUUID();
      if (body.model) thread.model = body.model;
      const turnId = randomUUID();
      page.desktopAttached = false;
      page.turns.push({ id: turnId, status: 'completed', messages: [user(body.text), reply('已收到')] });
      return json({ id: thread.id, turnId, model: thread.model, forked: body.fork });
    }
    if (path === 'threads') {
      const match=!url.searchParams.has('project') || url.searchParams.get('project')===thread.project;
      return json({ threads: match?[thread]:[], total: match?1:0 });
    }
    if (path === 'threads/' + thread.id) return json(page);
    errors.push('Unexpected URL ' + path);
    return json({}, 404);
  };
  const input = el('prompt');
  const type = value => {
    input.focus();
    input.value = value;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  const key = (init = {}, target = input) => {
    const event = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  window.eval(source('/markdown-it.min.js'));
  if (handset) {
    const phoneFile = file => readFile(new URL('../phone/' + file,import.meta.url),'utf8');
    doc.body.classList.add('phone', 'locked');
    doc.body.insertAdjacentHTML('afterbegin',await phoneFile('panel.html'));
    window.handset = {ready: Promise.resolve(), api: async (path,data) => {
      if (projectGate && path.startsWith('projects?')) await projectGate;
      if (data?.attachments) uploads.push(data.attachments);
      if (path.endsWith('/scope')) return {access:'read-only'};
      if (path.endsWith('/select')) {
        page.controlled=thread.id;
        return {access:'read-only'};
      }
      const result = await window.fetch(new URL('https://test.invalid/api/'+path),
        data ? {method:'POST',body:JSON.stringify(data)} : {});
      return result.json();
    }};
    const row = input.closest('.entry-row');
    row.getBoundingClientRect = () => ({top: !el('codex').classList.contains('home') ? 680 : 0,
      left:16, width:width-32, height:48});
    window.eval(await phoneFile('output-ui.js')+'\n'+await phoneFile('attachments.js')+'\n'+await phoneFile('phone.js')+'\n'+source('/app.js'));
    if (rotateBeforePairing) {
      // Simulate an orientation change before handset.ready has run its boot callback.
      layout.matches=!mobile;
      layout.dispatchEvent(new window.Event('change'));
    }
  } else window.eval(source('/app.js'));
  if (projectGate) await until(() => el('phone-destination'));
  else await until(() => (handset || !el('model').disabled) && el('threads').children.length > 0);
  const open = async () => {
    el('threads').querySelector('button').click();
    await until(() => !el('model').disabled && !el('codex').classList.contains('home') && el('title').textContent === thread.title);
    await delay(5);
  };
  return { el, input, type, key, requests, uploads, window, open, page, doc, animations, layout };
}

function attach(ui,kind,files) {
  const {el,window}=ui, input=el('attach-'+kind);
  el('tools').click();
  el('tool-menu').querySelector('.pick-'+kind).click();
  Object.defineProperty(input,'files',{value:files,configurable:true});
  input.dispatchEvent(new window.Event('change'));
}

test('local pairing copies plain digits, distinguishes device IDs and forgets stale values on switch or disconnect',async t=>{
  const read=file=>readFile(new URL('../phone/'+file,import.meta.url),'utf8');
  const dom=new JSDOM(await read('admin.html'),{runScripts:'outside-only',pretendToBeVisual:true});
  const {window}=dom, doc=window.document, el=id=>doc.getElementById(id);
  t.after(()=>window.close());
  let snapshot={inviting:'phone',seconds:42,code:'00123456'}, failed=false;
  const writes=[];
  window.navigator.clipboard={async writeText(value){
    if (failed) throw new Error('permission denied');
    writes.push(value);
  }};
  window.fetch=async (_,options)=>{
    const {slot,action}=JSON.parse(options.body);
    assert.equal(action,'status');
    if (!snapshot) throw new Error('disconnected');
    return {ok:true,json:async()=>({slot,link:'online',pairings:{},origin:'https://phone.example.test',...snapshot})};
  };
  const refresh=async next=>{
    snapshot=next;
    doc.dispatchEvent(new window.Event('visibilitychange'));
    await delay(0);
  };
  window.eval(await read('admin.js'));
  const copy=el('copy-digits'), label=copy.querySelector('span');
  await until(()=>!copy.disabled);
  assert.equal(el('digits').textContent,'0012 3456');
  assert.equal(label.textContent,'复制配对码');
  copy.click();
  await until(()=>label.textContent==='已复制');
  await refresh({...snapshot,seconds:41});
  assert.equal(label.textContent,'已复制');
  assert.deepEqual(writes,['00123456']);
  await refresh({...snapshot,seconds:0});
  assert.ok(el('pair-value').hidden && copy.disabled);
  copy.click();
  await refresh({inviting:'phone',pending:'12345678',seconds:20});
  assert.equal(label.textContent,'复制编号');
  copy.click();
  await delay(0);
  snapshot={paired:'1234ABCD'};
  el('web').click();
  assert.ok(el('pair-value').hidden && copy.disabled);
  await until(()=>!copy.disabled);
  assert.equal(label.textContent,'复制编号');
  copy.click();
  await delay(0);
  await refresh({link:'offline',paired:'1234ABCD'});
  assert.ok(copy.disabled);
  copy.click();
  await refresh({inviting:'web',seconds:22,code:'12345678'});
  failed=true;
  copy.click();
  await until(()=>el('issue').textContent.includes('复制失败'));
  await refresh(null);
  assert.ok(copy.disabled && el('pair-value').hidden && !el('digits').textContent);
  assert.deepEqual(writes,['00123456','12345678','1234ABCD']);
});

test('paired home has one stable header and a bottom composer before projects arrive or fail', async t => {
  for (const offline of [false, true]) {
    const gate = Promise.withResolvers();
    const { doc, el, input, requests } = await setup(t, { handset: true, mobile: true, projectGate: gate.promise });
    const row = input.closest('.entry-row');
    const checkHome = () => {
      assert.ok(!doc.body.classList.contains('locked') && !el('pair-page'));
      assert.ok(doc.body.classList.contains('phone-fresh') && el('codex').classList.contains('fresh'));
      assert.ok(el('composer').classList.contains('phone-editing'));
      assert.equal(input.closest('.entry-row'), row);
      assert.equal(doc.querySelectorAll('.mobile-greeting span:not(:empty)').length, 2);
      assert.equal(doc.querySelector('.top :is(.heading,.phone-project-title):not([hidden])'), null);
      assert.ok(el('quick-new').hidden && el('phone-link').hidden && el('permission').hidden);
      assert.ok(!el('phone-search').hidden && !el('theme').hidden && !el('phone-destination').hidden);
      assert.ok(el('send').disabled && !requests.length);
    };
    checkHome();
    assert.ok(input.disabled && el('tools').disabled && el('model').disabled);
    if (offline) {
      gate.reject(new Error('暂时离线'));
      await until(() => el('notice').textContent.includes('暂时离线'));
      assert.ok(input.disabled);
    } else {
      gate.resolve();
      await until(() => !el('model').disabled);
      assert.ok(!input.disabled);
    }
    checkHome();
  }
});

test('phone plus opens native pickers, preserves other tools and keeps attachments local until confirmed',async t=>{
  const ui=await setup(t,{mobile:true,handset:true});
  const {el,doc,window,requests,key,input,uploads}=ui;
  const chips=()=>doc.querySelectorAll('.attachment-chip');
  const file=new window.File(['sample'],'说明.txt',{type:'text/plain'});
  const png=new window.File(['fixture'],'截图.png',{type:'image/png'});
  const revoked=[];
  window.URL.createObjectURL=()=> 'blob:preview';
  window.URL.revokeObjectURL=url=>revoked.push(url);
  assert.equal(el('attach-camera').getAttribute('capture'),'environment');
  assert.ok(el('attach-file').multiple && el('attach-photo').multiple);
  el('tools').click();
  const main=el('tool-menu').querySelector('.attachment-actions');
  assert.deepEqual(Array.from(main.children,b=>b.textContent),['拍照','照片','文件','更多操作']);
  main.lastChild.click();
  assert.ok(main.hidden && !el('tool-menu').querySelector('.attachment-more').hidden);
  el('tool-menu').querySelector('.attachment-back').click();
  assert.ok(!main.hidden);
  el('tools').click();
  attach(ui,'photo',[png]);
  assert.equal(chips()[0].querySelector('img').alt,png.name);
  attach(ui,'file',[file]);
  assert.equal(chips().length,2);
  assert.ok(chips()[1].textContent.includes(file.name));
  chips()[0].querySelector('button').click();
  assert.equal(chips().length,1);
  assert.ok(revoked.length>=1);
  assert.equal(input.value,'');
  assert.ok(!el('send').disabled);
  key();
  assert.match(el('confirm-info').textContent,/1 个文件/);
  el('confirm-cancel').click();
  assert.equal(requests.length,0);
  assert.equal(uploads.length,0);
  assert.equal(chips().length,1);
  key();el('confirm-ok').click();
  await until(()=>el('messages').textContent.includes('已收到'));
  assert.equal(uploads[0][0],file);
  assert.equal(requests.length,1);
  assert.equal(requests[0].text,'请查看附件。');
  assert.equal(chips().length,0);
  assert.equal(window.handset.attachmentKey(),'');
});

test('file drafts stay with one destination, paste/drop work, invalid files never enable sending',async t=>{
  const ui=await setup(t,{handset:true,mobile:true});
  const {window,doc,open,el,input,requests}=ui;
  const file=name=>new window.File(['abc'],name);
  const chips=()=>doc.querySelectorAll('.attachment-chip');
  attach(ui,'file',[file('应用.exe')]);
  assert.ok(el('send').disabled);
  assert.match(el('notice').textContent,/不支持/);
  attach(ui,'file',[new window.File([],'empty.txt')]);
  assert.match(el('notice').textContent,/空文件/);
  attach(ui,'file',Array.from({length:7},()=>file('one.txt')));
  assert.match(el('notice').textContent,/6 个附件/);
  assert.equal(chips().length,0);
  input.dispatchEvent(Object.assign(new window.Event('paste',{cancelable:true}),{clipboardData:{files:[file('a.png')]}}));
  assert.equal(chips().length,1);
  await open();
  assert.equal(chips().length,0);
  input.dispatchEvent(Object.assign(new window.Event('drop',{bubbles:true,cancelable:true}),{dataTransfer:{files:[file('b.md')]}}));
  assert.equal(chips()[0].title,'b.md');
  el('quick-new').click();
  assert.equal(chips().length,1);
  assert.equal(chips()[0].title,'a.png');
  await until(()=>!el('model').disabled && el('threads').querySelector('.thread'));
  assert.equal(requests.length,0);
});

test('phone protects an attachment-only draft from unsupported models and retries the same selection once',async t=>{
  const ui=await setup(t,{handset:true,mobile:true,models:[{...astra,images:false},{...modelList[0],images:true}]});
  const {el,doc,window,requests,uploads}=ui;
  await until(()=>!el('model').disabled);
  const files=[new window.File(['image'],'one.png',{type:'image/png'}),new window.File(['hello'],'notes.txt')];
  attach(ui,'file',files);
  assert.equal(doc.querySelectorAll('.attachment-chip').length,2);
  assert.ok(el('send').disabled && !doc.querySelector('.attachment-warning').hidden);
  el('model').click();el('model-current').click();
  Array.from(el('model-list').children).find(b=>b.textContent.includes('Alpha')).click();
  assert.ok(!el('send').disabled && doc.querySelector('.attachment-warning').hidden);
  const api=window.handset.api;
  let first;
  window.handset.api=async (path,data,signal)=>{
    if (path==='threads' && data && !first) {first=data;throw Error('测试网络断开');}
    return api(path,data,signal);
  };
  el('send').click();el('confirm-ok').click();
  await until(()=>el('notice').textContent.includes('测试网络断开') && !el('send').disabled);
  assert.equal(doc.querySelectorAll('.attachment-chip').length,2);
  el('send').click();el('confirm-ok').click();
  await until(()=>el('messages').textContent.includes('已收到'));
  assert.equal(requests.length,1);
  assert.equal(requests[0].requestId,first.requestId);
  assert.equal(uploads[0][0],files[0]);
  assert.equal(uploads[0][1],files[1]);
});

test('waiting on an occupied thread keeps the same attachment and restores it when cancelled',async t=>{
  const ui=await setup(t,{handset:true,mobile:true,busy:true});
  const {el,doc,open,window,page,type,requests}=ui;
  await open();
  const file=new window.File(['hello'],'draft.txt');
  attach(ui,'file',[file]);type('请看看');
  const api=window.handset.api;
  window.handset.api=async (path,data,signal)=>{
    if (path.endsWith('/wait')) {
      assert.equal(data.attachments[0],file);
      page.delivery={requestId:data.requestId,text:data.text,files:[file.name],phase:'waiting'};
      page.waitingThread=page.thread.id;
      return {id:page.thread.id,waiting:true};
    }
    if (path.endsWith('/cancel')){
      assert.equal(page.delivery.requestId,data.requestId);
      delete page.delivery;delete page.waitingThread;
      return {ok:true};
    }
    return api(path,data,signal);
  };
  el('send').click();
  await until(()=>el('phone-confirm').open);
  el('confirm-ok').click();
  await until(()=>el('phone-confirm').open && !el('confirm-wait').hidden);
  el('confirm-wait').click();
  await until(()=>doc.querySelector('.phone-hint.waiting') && el('tools').disabled && page.delivery?.phase==='waiting');
  assert.equal(el('prompt').value,'');
  assert.equal(window.handset.selectedFiles().length,0);
  doc.querySelector('.phone-hint.waiting button').click();
  await until(()=>!el('prompt').readOnly && el('prompt').value==='请看看');
  assert.equal(window.handset.selectedFiles()[0],file);
  assert.equal(requests.length,0);
});

test('paired drawer moves unique controls between layouts and has working preferences',async t=>{
  const {el,doc,window,layout}=await setup(t,{handset:true,mobile:true});
  el('mobile-open').click();
  assert.ok(doc.querySelector('.drawer-dock #new') && doc.querySelector('.drawer-dock #find'));
  assert.deepEqual(Array.from(doc.querySelectorAll('#sidebar .navigation button'),b=>b.textContent),['主页','全部项目','已归档']);
  doc.querySelector('.drawer-actions button:last-child').click();
  assert.ok(el('drawer-settings').open);
  assert.ok(el('drawer-settings').contains(el('connection')));
  el('show-projects').click();el('dense-chats').click();
  assert.ok(el('sidebar').classList.contains('show-projects'));
  assert.equal(window.localStorage.getItem('phone-dense-chats'),'1');
  el('drawer-close').click();
  doc.querySelector('.drawer-archive').click();
  await until(()=>el('count').textContent==='已归档' && el('threads').querySelector('.thread'));
  el('new').click();
  assert.ok(!el('mobile-drawer').open);
  await until(()=>!el('model').disabled && el('count').textContent==='最近聊天' && el('threads').querySelector('.thread'));
  layout.matches=false;layout.dispatchEvent(new window.Event('change'));
  assert.equal(doc.querySelectorAll('#sidebar .navigation #new,#sidebar .navigation #find').length,2);
  assert.ok(el('sidebar').contains(el('profile')) && el('sidebar').contains(el('reload')));
});

test('phone model panel keeps opening position across focus loss and list changes',async t=>{
  const {el,window,doc,input}=await setup(t,{handset:true,mobile:true,visualHeight:768,models:[astra,...modelList]});
  const frame=()=>new Promise(done=>window.requestAnimationFrame(done));
  const sheet=el('model-sheet'), open=()=>el('model').click();
  await frame();
  input.focus();await frame();open();
  assert.ok(sheet.open && !sheet.classList.contains('from-keyboard'));
  el('model-current').click();
  assert.ok(!el('model-choices').hidden && !sheet.classList.contains('from-keyboard'));
  el('model-done').click();
  input.focus();
  const viewport=window.visualViewport;
  viewport.height=400;viewport.dispatchEvent(new window.Event('resize'));await frame();
  assert.ok(doc.body.classList.contains('keyboard-open'));
  el('model').dispatchEvent(new window.Event('pointerdown'));
  el('model').focus();await frame();
  assert.ok(!doc.body.classList.contains('keyboard-open'));
  open();el('model-current').click();
  assert.ok(sheet.classList.contains('from-keyboard') && !el('model-choices').hidden);
  el('model-done').click();
  viewport.height=768;viewport.dispatchEvent(new window.Event('resize'));await frame();
  open();assert.ok(!sheet.classList.contains('from-keyboard'));
});

test('phone opens a fresh chat, preserves cancelled draft and sends once with the confirmed project', async t=>{
  const {el,doc,key,type,requests,input}=await setup(t,{mobile:true,handset:true});
  assert.equal(doc.querySelector('.welcome span').textContent,'我们先从哪里开始呢？');
  assert.equal(doc.querySelectorAll('.mobile-greeting span:not(:empty)').length,2);
  assert.equal(el('phone-destination').textContent,'示例项目');
  type('新的问题');
  key();
  assert.equal(el('phone-confirm').open,true);
  assert.equal(el('confirm-access').hidden,true);
  el('confirm-cancel').click();
  assert.equal(input.value,'新的问题');
  assert.equal(requests.length,0);
  key();
  el('project-write').checked=true; // A hidden checkbox must never grant write access.
  el('confirm-ok').click();
  await until(()=>el('messages').textContent.includes('已收到'));
  assert.equal(requests.length,1);
  const {text,confirm,access}=requests[0];
  assert.deepEqual({text,confirm,access},{text:'新的问题',confirm:'project/root',access:'read-only'});
  el('quick-new').click();
  assert.equal(el('codex').classList.contains('fresh'),true);
  await until(()=>!el('model').disabled && el('threads').querySelector('.thread'));
});

test('phone exposes only linked outputs in the viewer and keeps pins out of recent chats',async t=>{
  const message=reply('[查看动画](C:/demo/a.html) ![动画预览](C:/demo/a.png)');
  message.outputs=['a.html','a.png'].map(name=>({name,key:name,href:'C:/demo/'+name}));
  const turns=[{id:randomUUID(),status:'completed',messages:[message]}];
  const {open,el,doc}=await setup(t,{mobile:true,handset:true,turns});
  await open();
  assert.deepEqual([...doc.querySelectorAll('.output-link')].map(n=>n.textContent),['查看动画','动画预览']);
  assert.equal(doc.querySelector('#sidebar #file-list, .thread-state > #file-list'),null);
  assert.ok(el('scope-card').contains(el('file-list')));
  el('permission').click();
  assert.equal(el('file-list').closest('[hidden]'),null);
  el('file-list').click();
  assert.equal(el('scope-card').hidden,true);
  assert.equal(el('output-panel').open,true);
  assert.equal(el('output-body').querySelectorAll('.file-row').length,2);
  el('output-close').click();
  assert.equal(el('output-body').children.length,0);
  const pin=el('scope-card').querySelector('button');
  el('permission').click();
  pin.click();
  assert.equal(doc.querySelectorAll('.pinned .thread').length,1);
  assert.equal(el('threads').querySelectorAll('.thread').length,0);
  el('permission').click();
  pin.click();
  assert.equal(el('threads').querySelectorAll('.thread').length,1);
});

test('phone shows answers with expandable questions and leaves pasted examples and malformed replies intact', async t => {
  const item = (n,answer) => ({questionItemId:JSON.stringify(['request_user_input_async','call_test',n]),question:'问题 '+n,answer});
  const wrap = body => '<send_user_message_question_reply>\n'+body+'\n</send_user_message_question_reply>';
  const full = wrap(JSON.stringify([item(0,'蓝色'),item(1,'<b>原样显示</b>')]));
  const examples = [wrap('['),wrap('[]'),wrap('[{"answer":"缺少问题"}]'),wrap(JSON.stringify([item(0,'ok'),null])),
    '请解释 '+full,full+' 后面还有文字','```\n'+full+'\n```'];
  const turns = [{id:randomUUID(),status:'completed',messages:[user(full),...examples.map(x=>user(x)),reply(full)]}];
  const {open,el} = await setup(t,{mobile:true,handset:true,turns});
  await open();
  const entries = [...el('messages').querySelectorAll('.user .text')];
  assert.deepEqual([...entries[0].querySelectorAll('summary')].map(n=>n.textContent),['蓝色','<b>原样显示</b>']);
  assert.equal(entries[0].querySelector('b'),null);
  assert.equal(entries[0].querySelector('.phone-question').textContent,'问题 0');
  assert.equal(entries[0].querySelector('details').open,false);
  assert.deepEqual(entries.slice(1).map(n=>n.textContent),examples);
  assert.match(el('messages').querySelector('.assistant').textContent,/send_user_message_question_reply/);
  assert.equal(turns[0].messages[0].text,full);
});

test('rotating before pairing leaves controls in the correct layout after boot',async t=>{
  const {el,doc}=await setup(t,{handset:true,rotateBeforePairing:true});
  await until(()=>!el('model').disabled);
  assert.ok(el('mobile-drawer').contains(el('sidebar')));
  assert.equal(doc.querySelectorAll('.mobile-greeting').length,1);
  el('model').click();
  assert.ok(el('model-sheet').open && el('model-sheet').contains(el('model-options')));
});

test('paired sidebar is informational and there is one working theme switch in the home header',async t=>{
  const {el,doc,layout,window}=await setup(t,{mobile:true,handset:true});
  const brand=doc.querySelector('#sidebar .wordmark');
  assert.equal(brand.tagName,'STRONG');
  assert.equal(brand.textContent,'Codex');
  assert.equal(brand.querySelector('svg'),null);
  assert.equal(el('profile').tagName,'DIV');
  assert.equal(el('profile').querySelector(':scope > svg'),null);
  assert.equal(el('brand-text').textContent,'我的电脑');
  assert.equal(doc.querySelector('#sidebar #theme, #phone-theme'),null);
  assert.equal(doc.querySelector('.top #theme'),el('theme'));
  assert.equal(el('theme').hidden,false);
  el('theme').click();
  assert.ok(doc.documentElement.classList.contains('dark'));
  assert.equal(el('theme').textContent,'切换到浅色模式');
  layout.matches=false;
  layout.dispatchEvent(new window.Event('change'));
  assert.ok(!el('theme').hidden && el('sidebar-slot').contains(el('sidebar')));
  el('theme').click();
  assert.ok(!doc.documentElement.classList.contains('dark'));
  assert.equal(window.localStorage.getItem('codex-appearance'),'light');
});

test('phone title is plain text, more actions live beside share, and empty chats have no files action',async t=>{
  const {el,doc,open,requests,key}=await setup(t,{mobile:true,handset:true});
  await open();
  assert.equal(el('title').tagName,'H1');
  assert.equal(el('title').textContent,'测试聊天');
  assert.equal(el('title').closest('button,[hidden]'),null);
  el('title').click();
  assert.ok(el('scope-card').hidden);
  assert.equal(el('permission').parentElement.previousElementSibling,el('phone-link'));
  assert.equal(el('permission').querySelector('use').getAttribute('href'),'#i-more');
  assert.equal(el('permission').getAttribute('aria-label'),'对话选项');
  assert.equal(doc.querySelector('#i-list'),null);
  el('permission').click();
  assert.ok(!el('scope-card').hidden && el('file-list').hidden);
  assert.deepEqual([...el('scope-card').querySelectorAll('button:not([hidden])')].map(b=>b.textContent),
    ['置顶','在项目中查看','控制此对话']);
  key({key:'Escape'},el('permission'));
  assert.ok(el('scope-card').hidden && doc.activeElement===el('permission'));
  assert.equal(requests.length,0);
});

test('phone keeps effort and model lists in one modal and retains project search in the catalog',async t=>{
  const {el,doc,open,requests}=await setup(t,{mobile:true,handset:true,models:[astra,...modelList],effort:'xhigh'});
  assert.ok(!doc.querySelector('.top .icon-button use[href="#i-folder"]'));
  const all=[...doc.querySelectorAll('#sidebar .navigation button')].find(b=>b.textContent==='全部项目');
  assert.ok(!el('phone-search').hidden && el('file-list').hidden);
  all.click();
  assert.ok(!el('catalog-title').hidden && el('phone-search').hidden && !el('quick-new').hidden);
  assert.ok(doc.querySelector('.phone-home .phone-search'));
  el('quick-new').click();
  assert.ok(el('catalog-title').hidden);
  await until(()=>el('threads').querySelector('button'));
  await open();
  assert.ok(el('phone-search').hidden && el('theme').hidden && !el('phone-link').hidden);
  assert.equal(doc.querySelector('#effort-quick,#i-bolt'),null);
  el('model').click();
  const centered=()=>{
    assert.ok(el('model-sheet').open && el('model-sheet').contains(el('model-options')));
    assert.equal(el('model').getAttribute('aria-controls'),'model-sheet');
    assert.ok(!el('model-options').classList.contains('above'));
    assert.equal(el('draft-mode'),null);
  };
  centered();
  el('effort-infinity').click();
  centered();
  el('model-current').click();
  centered();
  assert.ok(!el('model-choices').hidden);
  assert.equal(requests.length,0);
});

test('switching between the desktop popover and mobile sheet preserves one draft and selection',async t=>{
  const {el,doc,type,key,window,layout,input,requests}=await setup(t,{handset:true,models:[astra],effort:'xhigh'});
  await until(()=>!el('model').disabled);
  const resize=mobile=>{
    layout.matches=mobile;
    layout.dispatchEvent(new window.Event('change'));
  };
  type('先看一下\n暂时不发送');
  assert.ok(input.closest('.entry-row').classList.contains('expanded'));
  el('model').click();
  assert.equal(el('model').getAttribute('aria-controls'),'model-options');
  assert.ok(!el('model-options').hidden && !el('model-sheet').open);
  el('effort-infinity').click();
  resize(true);
  assert.ok(el('model-options').hidden && !el('model-sheet').open);
  assert.ok(el('mobile-drawer').contains(el('sidebar')));
  el('model').click();
  assert.ok(el('model-sheet').open);
  assert.equal(el('model-mode').textContent,'Persistent');
  el('effort-reset').click();
  assert.equal(el('effort').value,'0');
  assert.equal(el('model-mode').textContent,'低');
  key({key:'Escape'},el('effort'));
  assert.ok(!el('model-sheet').open);
  el('model').click();
  resize(false);
  assert.ok(el('sidebar-slot').contains(el('sidebar')));
  assert.ok(!el('model-sheet').open && el('model-options').hidden);
  assert.equal(doc.querySelectorAll('#model-options').length,1);
  assert.equal(el('model').getAttribute('aria-expanded'),'false');
  assert.equal(el('model-mode').textContent,'低');
  assert.equal(input.value,'先看一下\n暂时不发送');
  assert.equal(requests.length,0);
});

test('keyboard resizing follows a shrinking layout viewport and restores the home state',async t=>{
  const {el,doc,window,input,requests}=await setup(t,{handset:true,mobile:true});
  const frame=()=>new Promise(done=>window.requestAnimationFrame(done));
  const resize=async height=>{
    window.innerHeight=height;
    window.dispatchEvent(new window.Event('resize'));
    await frame();
  };
  await resize(652);
  input.focus();
  await resize(390);
  assert.ok(doc.body.classList.contains('keyboard-open'));
  assert.equal(doc.body.style.getPropertyValue('--mobile-height'),'390px');
  assert.ok(el('codex').classList.contains('fresh'));
  await resize(652);
  assert.ok(!doc.body.classList.contains('keyboard-open'));
  assert.equal(requests.length,0);
});

test('visual-only keyboard changes track scrolling without moving a zoomed viewport',async t=>{
  const {doc,window,input}=await setup(t,{handset:true,mobile:true,visualHeight:768});
  const viewport=window.visualViewport;
  const frame=()=>new Promise(done=>window.requestAnimationFrame(done));
  await frame();
  input.focus();
  viewport.height=422.3;
  viewport.offsetTop=21.6;
  viewport.dispatchEvent(new window.Event('resize'));
  await frame();
  assert.ok(doc.body.classList.contains('keyboard-open'));
  assert.equal(doc.body.style.getPropertyValue('--mobile-height'),'422px');
  assert.equal(doc.body.style.getPropertyValue('--mobile-top'),'22px');
  viewport.scale=1.8;
  viewport.offsetTop=55;
  viewport.dispatchEvent(new window.Event('scroll'));
  await frame();
  assert.equal(doc.body.style.getPropertyValue('--mobile-top'),'22px');
});

test('new chat has no mode switch and cancelling a write grant restores read-only',async t=>{
  const {el,doc,type,key,requests}=await setup(t,{handset:true,mobile:true,canWrite:true});
  await until(()=>!el('model').disabled);
  type('整理一下项目');
  key();
  assert.ok(!el('confirm-access').hidden && !el('project-write').checked);
  el('project-write').checked=true;
  el('confirm-cancel').click();
  el('model').click();
  assert.ok(el('model-sheet').open);
  assert.equal(doc.querySelector('#draft-mode,[data-mode="chat"],[data-mode="work"]'),null);
  el('model-current').click();
  assert.ok(!el('model-choices').hidden);
  el('model-done').click();
  key();
  assert.ok(!el('confirm-access').hidden && !el('project-write').checked);
  assert.match(el('confirm-info').textContent,/默认只读/);
  el('confirm-ok').click();
  await until(()=>el('messages').textContent.includes('已收到'));
  assert.equal(requests[0].access,'read-only');
  assert.equal(requests.length,1);
});

test('paired desktop model menu has no mode switch and writing requires an explicit checkbox',async t=>{
  const {el,type,key,requests}=await setup(t,{handset:true,canWrite:true});
  await until(()=>!el('model').disabled);
  el('model').click();
  assert.ok(!el('model-options').hidden);
  assert.equal(el('draft-mode'),null);
  el('model').click();
  type('新建一条工作对话');
  key();
  assert.ok(!el('confirm-access').hidden && !el('project-write').checked);
  el('project-write').checked=true;
  el('confirm-ok').click();
  await until(()=>el('messages').textContent.includes('已收到'));
  assert.equal(requests[0].access,'workspace-write');
  assert.equal(requests.length,1);
});

test('phone opens without a hidden-row slide and waits for explicit consent before one Enter send', async t => {
  const {open,el,input,type,key,requests,animations} = await setup(t,{mobile:true,handset:true,models:[astra],effort:'xhigh'});
  await open();
  assert.ok(!el('quick-new').hidden);
  assert.equal(el('model-mode').textContent,'极高');
  type('草稿\n第二行');
  assert.ok(input.closest('.entry-row').classList.contains('expanded'));
  type('hi');
  assert.ok(!input.closest('.entry-row').classList.contains('expanded'));
  assert.ok(!animations.some(a=>a.frames.some(f=>f.transform?.includes('translateY'))));
  key({isComposing:true});
  assert.ok(!el('phone-confirm').open && !input.readOnly);
  key();
  assert.ok(input.readOnly && el('send').disabled && el('composer').classList.contains('is-pending'));
  await until(()=>el('phone-confirm').open);
  assert.equal(requests.length,0);
  el('confirm-cancel').click();
  assert.equal(input.value,'hi');
  key();
  await until(()=>el('phone-confirm').open);
  el('confirm-ok').click();
  await until(()=>!input.readOnly && el('messages').querySelector('.assistant'));
  assert.deepEqual(requests.map(r=>r.text),['hi']);
  assert.equal(input.value,'');
});

test('composer sends once via Enter, protects IME and still supports Shift, Ctrl and Meta', async t => {
  const { input, el, type, key, requests, window, doc } = await setup(t);
  assert.ok(el('composer').contains(el('model')));
  assert.ok(!doc.querySelector('.top').contains(el('model')));
  assert.ok(doc.querySelector('.navigation').contains(el('find')));
  assert.equal(el('new').getAttribute('aria-current'), 'true');
  type('   ');
  assert.equal(key(), true);
  type('中文');
  assert.equal(key({ shiftKey: true }), false);
  assert.equal(key({ isComposing: true }), false);
  assert.equal(key({ keyCode: 229 }), false);
  input.dispatchEvent(new window.CompositionEvent('compositionstart'));
  assert.equal(key(), false);
  input.dispatchEvent(new window.CompositionEvent('compositionend'));
  key();
  assert.equal(key({ repeat: true }), true);
  assert.equal(requests.length, 0);
  await delay(48);
  type('第一行\n第二行');
  assert.ok(input.closest('.entry-row').classList.contains('expanded'));
  for (const mods of [{}, { ctrlKey: true }, { metaKey: true }]) {
    const expected = requests.length + 1;
    assert.equal(key(mods), true);
    key(mods);
    await until(() => !input.readOnly && el('messages').querySelectorAll('.assistant').length === expected);
    assert.equal(requests.length, expected);
    assert.equal(el('messages').querySelectorAll('.user').length, expected);
    assert.equal(input.value, '');
    assert.equal(doc.activeElement, input);
    assert.ok(!input.closest('.entry-row').classList.contains('expanded'));
    type('后续' + expected);
  }
  assert.equal(requests[0].text, '第一行\n第二行');
  assert.equal(new Set(requests.map(r => r.requestId)).size, 3);
});

test('selecting a model and supported reasoning effort affects the next request', async t => {
  const { el, type, key, requests } = await setup(t);
  assert.equal(el('model-name').textContent, 'Alpha');
  assert.equal(el('model-mode').textContent, '低');
  el('model').click();
  assert.ok(!el('effort-panel').hidden && el('model-choices').hidden);
  assert.ok(el('model-options').classList.contains('above'));
  assert.ok(el('effort-infinity').hidden);
  assert.equal(el('effort-dots').children.length, 3);
  el('model-current').click();
  assert.ok(!el('model-choices').hidden);
  el('model-list').children[1].click();
  assert.equal(el('model-label').textContent, 'Beta');
  assert.equal(el('effort').max, '1');
  assert.equal(el('effort-label').textContent, '中');
  const range = el('effort');
  range.value = '1';
  range.dispatchEvent(new range.ownerDocument.defaultView.Event('input'));
  assert.equal(el('model-name').textContent, 'Beta');
  assert.equal(el('model-mode').textContent, '高');
  assert.equal(key({ key: 'ArrowUp' }, range), false);
  key({}, range);
  assert.ok(el('model-options').hidden);
  assert.equal(requests.length, 0);
  type('使用选择的模型'); key();
  assert.equal(requests[0].model, 'beta');
  assert.equal(requests[0].effort, 'high');
  await until(() => !el('model').disabled && el('messages').querySelector('.assistant'));
  el('model').click();
  assert.ok(el('model-options').classList.contains('above'));
});

test('Astra keeps the model visible, uses the full regular range and has a separate Persistent toggle', async t => {
  const { el, window, requests, type, key } = await setup(t, { models: [astra, ...modelList], effort: 'xhigh' });
  const slider = el('effort'), infinity = el('effort-infinity');
  const select = i => {
    slider.value = i;
    slider.dispatchEvent(new window.Event('input'));
  };
  el('model').click();
  assert.equal(el('model-label').textContent, '6.3 Astra');
  assert.equal(el('model-name').textContent, '6.3 Astra');
  assert.equal(el('model-mode').textContent, '极高');
  assert.match(slider.getAttribute('aria-valuetext'), /^极高，.*复杂问题/);
  assert.equal(slider.value, '3');
  assert.equal(slider.max, '5');
  assert.equal(el('effort-dots').childElementCount, 6);
  assert.equal(el('effort-panel').style.getPropertyValue('--amount'), '0.6');
  assert.equal(el('effort-dots').querySelectorAll('.filled').length, 4);
  assert.ok(!infinity.hidden && el('effort-warning').hidden);
  for (const [i, label] of ['低', '中', '高', '极高', '最高', 'Ultra'].entries()) {
    select(i);
    assert.equal(el('effort-label').textContent, label);
    assert.equal(el('model-mode').textContent, label);
    assert.equal(el('model').parentElement.dataset.effort, astra.efforts[i]);
    assert.equal(el('effort-warning').hidden, label !== 'Ultra');
  }
  infinity.click();
  assert.equal(el('effort-label').textContent, 'Persistent');
  assert.equal(el('model-mode').textContent, 'Persistent');
  assert.equal(infinity.getAttribute('aria-pressed'), 'true');
  assert.equal(slider.value, '6');
  assert.ok(!el('effort-warning').hidden);
  assert.equal(el('effort-warning').textContent, '使用额度消耗更快');
  infinity.click();
  assert.equal(el('model-mode').textContent, 'Ultra');
  select(2);
  infinity.click();
  infinity.click();
  assert.equal(el('model-mode').textContent, '高');
  infinity.click();
  select(3);
  assert.equal(infinity.getAttribute('aria-pressed'), 'false');
  assert.ok(el('effort-warning').hidden);
  infinity.click();
  type('继续这个任务'); key();
  await until(() => requests.length === 1 && el('messages').querySelector('.assistant'));
  assert.equal(requests[0].model, astra.id);
  assert.equal(requests[0].effort, 'persistent');
});

test('restoring default explicitly overrides configured xhigh, including on narrow screens', async t => {
  const { el, type, key, requests } = await setup(t, { mobile: true, models: [astra], effort: 'xhigh' });
  el('model').getBoundingClientRect = () => ({ top: 85, bottom: 119, right: 256 });
  el('model').click();
  assert.ok(!el('model-options').classList.contains('above'));
  el('effort-infinity').click();
  el('effort-reset').click();
  assert.equal(el('model-mode').textContent, '低');
  assert.equal(el('effort').value, '0');
  assert.ok(el('effort-warning').hidden);
  type('恢复默认'); key();
  await until(() => requests.length === 1 && el('messages').querySelector('.assistant'));
  assert.equal(requests[0].effort, 'low');
});

test('model change clears special modes and respects each model’s capabilities', async t => {
  const sol = { ...astra, id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: astra.efforts.slice(0, -1) };
  const { el, type, key, requests, window } = await setup(t, { models: [astra, sol], effort: 'persistent' });
  el('model').click();
  assert.equal(el('model-mode').textContent, 'Persistent');
  el('effort-infinity').click();
  assert.equal(el('model-mode').textContent, '低');
  el('effort-infinity').click();
  el('model-current').click();
  el('model-list').children[1].click();
  assert.ok(el('effort-infinity').hidden && el('effort-warning').hidden);
  assert.equal(el('model-name').textContent, '6.2 Sol');
  const slider = el('effort');
  slider.value = slider.max;
  slider.dispatchEvent(new window.Event('input'));
  assert.equal(el('model-mode').textContent, 'Ultra');
  type('测试'); key();
  await until(() => requests.length === 1 && el('messages').querySelector('.assistant'));
  assert.equal(requests[0].model, sol.id);
  assert.equal(requests[0].effort, 'ultra');
});

test('Key mode has a direct model list, no local history tools or unsupported effort', async t => {
  const { el, type, key, requests, animations } = await setup(t, { keyMode: true, reduced: true, mobile: true });
  assert.equal(el('chat-tab'), null);
  assert.ok(el('project-section').hidden);
  assert.ok(el('target').hidden);
  assert.ok(el('mobile-drawer').contains(el('sidebar')));
  el('mobile-open').click();
  assert.ok(el('mobile-drawer').open);
  el('mobile-close').click();
  el('model').click();
  assert.ok(el('effort-panel').hidden && !el('model-choices').hidden);
  assert.ok(el('effort-infinity').hidden && el('model-mode').hidden);
  assert.equal(el('model-options').style.getPropertyValue('--shift'), '34px');
  el('model-list').children[2].click();
  assert.equal(el('model-name').textContent, 'Plain');
  type('演示消息'); key();
  await until(() => el('messages').querySelector('.assistant'));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, 'plain');
  assert.ok(!Object.hasOwn(requests[0], 'effort'));
  assert.equal(animations.length, 0);
});

const completed = () => ({ id: randomUUID(), status: 'completed', messages: [reply('之前的回复')] });
const resync = window => window.dispatchEvent(new window.Event('online'));

test('Enter never opts in to waiting or forking, normal send resumes after release', async t => {
  const { el, input, open, type, key, requests, page, window } = await setup(t, { busy: true });
  await open();
  type('保留在原对话的草稿');
  assert.equal(el('run').textContent, '桌面占用中');
  assert.equal(el('fork-choice').hidden, false);
  assert.equal(el('wait-original').hidden, false);
  assert.equal(el('fork').disabled, true);
  key(); key();
  await delay(15);
  assert.equal(requests.length, 0);
  assert.equal(input.readOnly, false);
  assert.equal(input.value, '保留在原对话的草稿');
  page.desktopAttached = false;
  resync(window);
  await until(() => el('fork-choice').hidden);
  assert.equal(requests.length, 0);
  assert.match(el('notice').textContent, /已释放/);
  key();
  await until(() => el('messages').querySelector('.assistant'));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].fork, false);
  assert.equal(input.value, '');
  assert.ok(el('notice').hidden);
});

test('a late busy rejection can be queued explicitly, then sent once with the original request and model', async t => {
  const { el, input, open, type, key, requests, page, window } = await setup(t, { models: [astra], effort: 'xhigh' });
  await open();
  const original = page.thread.id;
  el('model').click(); el('effort-infinity').click();
  type('接着原对话');
  page.desktopAttached = true; // Desktop acquired the thread after the last snapshot.
  key();
  await until(() => !input.readOnly && !el('fork-choice').hidden && !el('run').hidden);
  assert.match(el('fork-hint').textContent, /未发送/);
  assert.equal(requests.length, 1);
  el('wait-original').click();
  assert.ok(input.readOnly && el('send').disabled && el('model').disabled);
  assert.ok(!el('cancel-wait').hidden);
  key();
  await delay(15);
  assert.equal(requests.length, 1);
  page.desktopAttached = false;
  page.desktopRunning = true;
  resync(window);
  await until(() => el('run').textContent === '桌面处理中');
  assert.equal(requests.length, 1);
  page.desktopRunning = false;
  resync(window); resync(window);
  await until(() => el('messages').querySelector('.assistant') && !input.readOnly);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].requestId, requests[1].requestId);
  assert.equal(requests[1].fork, false);
  assert.equal(requests[1].text, '接着原对话');
  assert.equal(requests[1].model, astra.id);
  assert.equal(requests[1].effort, 'persistent');
  assert.equal(window.location.hash, '#thread=' + original);
  assert.equal(input.value, '');
});

test('cancel or leave a waiting chat keeps its draft and cannot send on a later unlock', async t => {
  const { el, input, open, type, requests, page, window } = await setup(t, { busy: true });
  await open();
  type('取消草稿');
  el('wait-original').click();
  el('cancel-wait').click();
  assert.ok(!input.readOnly && !el('model').disabled);
  assert.equal(input.value, '取消草稿');
  el('wait-original').click();
  el('new').click();
  page.desktopAttached = false;
  await open();
  resync(window);
  await delay(15);
  assert.equal(input.value, '取消草稿');
  assert.equal(requests.length, 0);
});

test('a wait is consumed on a second conflict and never retries in a loop', async t => {
  const reject = (data, json) => json({ code: 'thread_busy', error: 'occupied again' }, 409);
  const { el, input, open, type, requests, page, window } = await setup(t, { busy: true, reject });
  await open();
  type('只尝试一次');
  el('wait-original').click();
  page.desktopAttached = false;
  resync(window);
  await until(() => requests.length === 1 && !input.readOnly);
  resync(window); resync(window);
  await delay(20);
  assert.equal(requests.length, 1);
  assert.equal(input.value, '只尝试一次');
  assert.match(el('fork-hint').textContent, /未发送/);
  assert.ok(!el('wait-original').hidden);
});

test('changing the project permissions while waiting cancels the send', async t => {
  const { el, input, open, type, requests, page, window } = await setup(t, { busy: true });
  await open();
  type('原来的只读消息');
  el('wait-original').click();
  page.thread.write = true;
  page.desktopAttached = false;
  resync(window);
  await until(() => !input.readOnly);
  assert.equal(requests.length, 0);
  assert.equal(input.value, '原来的只读消息');
  assert.match(el('notice').textContent, /已取消等待/);
});

test('an explicit copy supersedes a wait, sends once and switches to the acknowledged copy', async t => {
  const { el, input, type, open, page, requests, window } = await setup(t, { busy: true, turns: [completed()] });
  await open();
  const original = page.thread.id;
  type('副本接续');
  assert.ok(!el('fork').disabled);
  el('wait-original').click();
  el('fork').click(); el('fork').click();
  await until(() => !input.readOnly && el('messages').textContent.includes('已收到'));
  resync(window);
  await delay(15);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].fork, true);
  assert.equal(requests[0].text, '副本接续');
  assert.notEqual(page.thread.id, original);
  assert.equal(window.location.hash, '#thread=' + page.thread.id);
  assert.equal(input.value, '');
  assert.ok(el('fork-choice').hidden);
});


test('duplicate live release snapshots revalidate full history and send only once', async t => {
  let stream;
  const live = () => new Response(new ReadableStream({ start(controller) { stream = controller; } }),
    { headers: { 'Content-Type': 'application/x-ndjson' } });
  const { el, open, type, page, requests, input } = await setup(t, { busy: true, live, turns: [completed()] });
  await open();
  await until(() => stream);
  type('在原对话发送一次');
  el('wait-original').click();
  await delay(15);
  const snapshot = { type: 'snapshot', desktopRunning: false, desktopAttached: false, running: false, turns: page.turns };
  const release = () => stream.enqueue(new TextEncoder().encode((JSON.stringify(snapshot) + '\n').repeat(2)));
  release();
  await delay(20);
  assert.equal(requests.length, 0, 'the full history still reports an owner');
  assert.ok(input.readOnly);
  page.desktopAttached = false;
  release();
  await until(() => el('messages').textContent.includes('已收到') && !input.readOnly);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].fork, false);
  stream.close();
});

test('Key mode never offers a desktop wait or fork', async t => {
  const { el, open, type } = await setup(t, { keyMode: true, busy: true, turns: [completed()] });
  await open();
  type('隔离会话');
  assert.ok(el('fork-choice').hidden);
  el('wait-original').click();
  assert.ok(!el('prompt').readOnly);
});

test('compact progress preserves errors, final reply, user boundaries and the open disclosure', async t => {
  const messages = [user('任务一'), ...Array.from({ length: 14 }, (_, i) => command(i, i === 6)),
    { ...reply('中途更新'), commentary: true },
    { id: 'files', role: 'activity', kind: 'file', text: '文件变更 · example.txt' },
    reply('最终回复', 'final'), user('另一个问题'), { ...reply('唯一一条回复'), commentary: true }];
  const turns = [{ id: 'first', status: 'completed', messages }];
  const { el, open, window, page } = await setup(t, { turns });
  await open();
  const panel = el('messages');
  const details = panel.querySelector('details');
  const summary = details.querySelector('summary').textContent;
  assert.ok(summary.includes('14 条命令'));
  assert.ok(summary.includes('1 次文件操作'));
  assert.ok(summary.includes('1 条异常'));
  assert.equal(panel.querySelectorAll('.activity').length, 0);
  assert.equal(panel.querySelectorAll('.message.user').length, 2);
  assert.equal(panel.querySelectorAll('.message.assistant').length, 2);
  assert.equal(panel.querySelectorAll('.copy-reply').length, 2);
  const article = panel.querySelector('.message.assistant');
  assert.ok(article.textContent.includes('最终回复'));
  assert.ok(panel.textContent.includes('唯一一条回复'));
  details.open = true;
  await until(() => details.textContent.includes('example.txt'));
  assert.ok(details.textContent.includes('中途更新'));
  assert.ok(details.textContent.includes('× 6'));
  assert.equal(details.querySelectorAll('.activity.failed').length, 1);
  page.turns[0].messages.find(m => m.id === 'final').text += '（已完整）';
  window.dispatchEvent(new window.Event('online'));
  await until(() => panel.textContent.includes('（已完整）'));
  assert.equal(panel.querySelector('details'), details);
  assert.equal(details.open, true);
  assert.equal(panel.querySelector('.message.assistant'), article);
});

test('a paired project opens a scoped composer with history only in the sidebar, on desktop and mobile',async t=>{
  for (const mobile of [false,true]) {
    const ui=await setup(t,{mobile,handset:true,extraProjects:[
      {id:'second',kind:'project',name:'第二个项目',roots:[{id:'docs',label:'文档目录',ready:true}]},
      {id:'closed',kind:'folder',name:'旧项目',roots:[{id:'gone',label:'无效目录',ready:false}]}
    ]});
    const {doc,el,type,input,key,requests,open}=ui;
    const all=[...doc.querySelectorAll('#sidebar .navigation button')].find(b=>b.textContent==='全部项目');
    const go=async index=>{
      all.click();
      assert.ok(!el('catalog-title').hidden && input.disabled);
      doc.querySelectorAll('.phone-home .phone-project')[index].click();
      await until(()=>el('threads').querySelector('button') || el('threads').textContent.includes('还没有聊天'));
      assert.ok(el('catalog-title').hidden && el('codex').classList.contains('project-home'));
      assert.ok(el('composer').classList.contains('phone-editing'));
      assert.equal(doc.querySelectorAll('#codex .thread, #project-chats, #project-recent').length,0);
      assert.ok(!el('phone-search').hidden && el('permission').hidden);
    };
    await go(0);
    assert.equal(doc.querySelector('.welcome span').textContent,'示例项目');
    assert.equal(el('threads').querySelectorAll('button').length,1);
    assert.equal(el('sidebar').querySelectorAll('[aria-current=true]').length,1);
    assert.ok(!input.disabled && !el('model').disabled);
    el('phone-search').click();
    await until(()=>el('picker-results').querySelector('.thread'));
    assert.equal(el('picker-title').textContent,'示例项目');
    el('picker-close').click();
    type('保留在第一个项目');
    await open();
    assert.equal(input.value,'');
    el('new').click();
    assert.equal(input.value,'保留在第一个项目');
    assert.ok(el('codex').classList.contains('project-home'));
    await go(2);
    assert.ok(input.disabled && el('tools').disabled && el('send').disabled);
    await go(1);
    await until(()=>!el('model').disabled);
    assert.equal(input.value,'');
    assert.equal(el('threads').querySelectorAll('button').length,0);
    type('在第二个项目中提问');
    key();
    assert.equal(el('confirm-title').textContent,'文档目录');
    assert.equal(requests.length,0);
    el('confirm-ok').click();
    await until(()=>el('messages').textContent.includes('已收到'));
    assert.equal(requests.length,1);
    assert.equal(requests[0].confirm,'second/docs');
    assert.equal(requests[0].access,'read-only');
  }
});

test('project navigation, project drafts, keyboard search, sidebar and theme are retained', async t => {
  const { el, input, doc, type, key, open } = await setup(t);
  type('项目草稿');
  el('project-toggle').click();
  assert.ok(el('project-list').inert);
  el('project-toggle').click();
  assert.equal(el('project-list').inert, false);
  el('project-rows').firstElementChild.click();
  await until(() => el('threads').querySelector('button'));
  assert.ok(el('codex').classList.contains('project-home') && !input.disabled);
  assert.equal(doc.querySelector('#codex .thread'),null);
  el('project-search').click();
  await until(()=>el('picker-results').querySelector('button'));
  assert.equal(el('picker-title').textContent,'示例项目');
  el('picker-close').click();
  assert.equal(doc.querySelector('.welcome span').textContent, '示例项目');
  await open();
  assert.equal(input.value, '');
  assert.equal(el('sidebar').querySelectorAll('[aria-current=true]').length, 1);
  type('历史草稿');
  key({ key: 'k', ctrlKey: true });
  await until(() => el('picker-results').querySelector('button'));
  assert.ok(el('picker').open);
  el('picker-close').click();
  el('new').click();
  assert.equal(input.value, '项目草稿');
  await open();
  assert.equal(input.value, '历史草稿');
  el('collapse').click();
  assert.ok(el('sidebar-slot').inert);
  el('mobile-open').click();
  assert.equal(el('sidebar-slot').inert, false);
  el('profile').click();
  el('theme').click();
  assert.ok(doc.documentElement.classList.contains('dark'));
});

test('live deltas preserve surrounding DOM, append once and stop cleanly at a final snapshot', async t => {
  let stream;
  const turn = { id: 'turn', status: 'inProgress',
    messages: [user('分析示例'), command(1), command(2), reply('第一段', 'answer')] };
  const live = () => new Response(new ReadableStream({ start(controller) { stream = controller; } }),
    { headers: { 'Content-Type': 'application/x-ndjson' } });
  const { open, page, el, animations } = await setup(t, { turns: [turn], live });
  page.running = true;
  await open();
  await until(() => stream);
  const push = (...frames) => stream.enqueue(new TextEncoder().encode(
    frames.map(frame => JSON.stringify(frame) + '\n').join('')));
  push({ ...page, type: 'snapshot' });
  await until(() => !el('stop').hidden);
  await delay(15);
  const messages = el('messages');
  const before = [...messages.querySelectorAll('.turn, .user, .work-log, .assistant, .working')];
  assert.equal(before.length, 5);
  const initialMotions = animations.length;
  const delta = { type: 'delta', turnId: 'turn', itemId: 'answer', offset: 3, text: '继续' };
  push(delta, delta, { ...delta, offset: 5, text: '。' });
  await until(() => messages.textContent.includes('第一段继续。'));
  assert.equal(messages.querySelector('.assistant .text').textContent, '第一段继续。');
  assert.ok(before.every(node => node.isConnected));
  assert.equal(animations.length, initialMotions);
  page.turns[0].messages.at(-1).text = '第一段继续。';
  page.running = false;
  turn.status = 'completed';
  push({ ...page, type: 'snapshot' }, { ...delta, offset: 6, text: '过期' });
  await until(() => el('stop').hidden);
  assert.equal(messages.querySelectorAll('.copy-reply').length, 1);
  assert.ok(!messages.textContent.includes('过期'));
  stream.close();
});

test('network error keeps the draft and reuses its send identifier for a manual retry', async t => {
  const reject = async () => { throw new Error('offline'); };
  const { type, key, requests, input, el } = await setup(t, { reject });
  type('断线的草稿');
  key();
  await until(() => !input.readOnly);
  assert.equal(requests.length, 1);
  assert.equal(input.value, '断线的草稿');
  assert.ok(el('notice').textContent.includes('网络'));
  key();
  await until(() => !input.readOnly);
  assert.equal(requests[1].requestId, requests[0].requestId);
  type('另一条消息');
  key();
  await until(() => !input.readOnly);
  assert.notEqual(requests[2].requestId, requests[0].requestId);
});

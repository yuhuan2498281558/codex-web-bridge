'use strict';
// Loaded only in the paired workbench, after the device signing adapter.
Object.assign(window.handset, (() => {
  let home, more, permissionAction, pending, caption, projectTitle, files, destination, all, pin, pinned, sheet, dialogIntent;
  let access = '', delivery, failedId, returnToWait;
  let draftMode = 'work', greeting, subheading;
  const active = () => Boolean(state.id && phone.controlled === state.id && state.details?.ready && !state.details.archived);
  const waiting = () => active() && delivery?.id === state.id && ['waiting','sending'].includes(delivery.phase);
  const accessNames = { 'read-only':'只读', 'workspace-write':'项目可写', 'danger-full-access':'完整访问', 'copy-only':'仅限只读副本' };
  // Only unwrap complete Codex choice replies. Keep the original transcript intact.
  function userBubble(text,files) {
    const raw = () => make('div',text,'text');
    if (files?.length) {
      const bubble=raw(), list=make('div',undefined,'sent-files');
      for (const name of files) {
        const item=make('span',name);
        item.prepend(icon(/\.(jpe?g|png|webp|gif)$/i.test(name)?'photo':'attach'));
        list.append(item);
      }
      bubble.prepend(list);
      return bubble;
    }
    const envelope = /^\s*<send_user_message_question_reply>([\s\S]*)<\/send_user_message_question_reply>\s*$/.exec(text);
    if (!envelope) return raw();
    let answers;
    try {
      answers = JSON.parse(envelope[1]);
      if (!Array.isArray(answers) || !answers.length || !answers.every(row => {
        if (typeof row?.question !== 'string' || typeof row.answer !== 'string' ||
            !row.question.trim() || !row.answer.trim() || typeof row.questionItemId !== 'string') return false;
        const key = JSON.parse(row.questionItemId);
        return Array.isArray(key) && key[0] === 'request_user_input_async' && typeof key[1] === 'string' &&
          Number.isInteger(key[2]) && key[2] >= 0;
      })) return raw();
    } catch { return raw(); }
    const bubble = make('div',undefined,'text phone-answers');
    for (const {question,answer} of answers) {
      const detail = make('details'), label = make('summary');
      label.append(make('span',answer),icon('down'));
      detail.append(label, make('div',question,'phone-question'));
      bubble.append(detail);
    }
    return bubble;
  }
  let catalogOpen=false;
  const isNew=()=>!state.id && !state.filter && !catalogOpen;
  const browse=id=>{catalogOpen=!id;};
  let pins=new Set();
  try { pins=new Set(JSON.parse(localStorage.getItem('phone-pins') || '[]')); } catch {}
  function drawPins() {
    const rows=state.threads.filter(t=>pins.has(t.id));
    show(pinned,Boolean(rows.length));
    pinned.replaceChildren(make('h3','置顶'),...rows.map(t=>threadButton(t)));
    pin.querySelector('span').textContent=pins.has(state.id)?'取消置顶':'置顶';
  }
  function start(focus=true) {
    if (!state.ready || state.pending) return;
    const project=state.details?.project || state.filter || state.start;
    closeDrawer();
    catalogOpen=false;
    state.filter='';state.archived=false;
    choose(null,group(project)?.roots.some(r=>r.ready) ? project : null);
    void refreshList();
    if (focus) $('prompt').focus({preventScroll:true});
  }
  async function copyLink() {
    closeMenu();
    try {await navigator.clipboard.writeText(location.href);note('已复制链接，仅配对浏览器可打开。');}
    catch {note('请从浏览器地址栏复制链接。');}
  }
  function headerAction(id,label,glyph,action) {
    const button=actionButton(label,glyph,'icon-button',action);
    button.id=id;
    button.title=label;
    button.querySelector('span').className='sr';
    document.querySelector('.thread-state').append(button);
    return button;
  }
  function updateGreeting() {
    const hour = new Date().getHours();
    const [first,second] = hour < 5 ? ['嗨，夜猫子 🥱','什么事让你睡不着？'] :
      hour < 11 ? ['早上好 ☀️','今天从哪里开始？'] :
      hour < 14 ? ['中午好 👋','想聊点什么？'] :
      hour < 18 ? ['下午好 👋','有什么我能帮忙的？'] :
      ['晚上好 🌙','今晚想做点什么？'];
    if (greeting.textContent !== first) {
      greeting.textContent = first;
      subheading.textContent = second;
    }
  }
  // Reuse the same inputs, range, and model list on either side of the breakpoint.
  function layout(compact) {
    // A rotation can fire before the device is paired. Boot applies the latest size after init.
    if (!greeting) return;
    phone.sidebarLayout(compact);
    const setting=$('model').parentElement, panel=$('model-options');
    const parent=compact ? $('model-sheet') : setting;
    if (panel.parentElement!==parent) parent.append(panel);
    $('model').setAttribute('aria-haspopup',compact ? 'dialog' : 'true');
    $('model').setAttribute('aria-controls',compact ? 'model-sheet' : 'model-options');
    $('mobile-open').querySelector('use').setAttribute('href',compact ? '#i-menu' : '#i-panel');
    updateGreeting();
  }
  function initSidebar() {
    const nav=document.querySelector('#sidebar .navigation');
    const scroll=document.querySelector('#sidebar .thread-scroll');
    const footer=document.querySelector('#sidebar .profile');
    const dock=make('div',undefined,'drawer-dock'), actions=make('div',undefined,'drawer-actions');
    const settings=$('drawer-settings');
    const home=actionButton('主页','home','side-item drawer-home',()=>start(false));
    const archive=actionButton('已归档','archive','side-item drawer-archive',()=>{
      if (state.pending || !state.ready) return;
      $('archive-menu').querySelector('[data-archived="'+!state.archived+'"]').click();
    });
    const prefs=actionButton('侧栏设置','settings','icon-button',()=>{closeMenu();settings.showModal();});
    prefs.setAttribute('aria-haspopup','dialog');
    prefs.querySelector('span').className='sr';
    $('drawer-close').onclick=()=>settings.close();
    settings.addEventListener('click',event=>{
      if (event.target===settings) {
        const box=settings.getBoundingClientRect();
        if (event.clientY<box.top || event.clientY>box.bottom || event.clientX<box.left || event.clientX>box.right) settings.close();
      }
    });
    for (const id of ['show-projects','dense-chats']) {
      const input=$(id);
      try {input.checked=localStorage.getItem('phone-'+id)==='1';} catch {}
      const apply=()=>sidebar.classList.toggle(id,input.checked);
      apply();
      input.onchange=()=>{
        apply();
        try {localStorage.setItem('phone-'+id,input.checked?'1':'0');} catch {}
      };
    }
    actions.append(prefs);
    dock.append(actions);
    $('sidebar').append(dock);
    nav.prepend(home);
    nav.append(archive);
    const newLabel=$('new').querySelector('span');
    phone.sidebarLayout=compact=>{
      if (compact) {
        scroll.prepend(nav,$('back-to-run'),returnToWait);
        dock.prepend($('new'));
        actions.prepend($('find'));
        $('drawer-options').prepend($('profile'));
        $('drawer-options').append($('reload'));
        newLabel.textContent='新建';
      } else {
        if (settings.open) settings.close();
        scroll.before(nav,$('back-to-run'),returnToWait);
        all.before($('new'),$('find'));
        footer.prepend($('profile'));
        $('archive-menu').before($('reload'));
        newLabel.textContent='新聊天';
      }
    };
    phone.sidebarState=()=>{
      archive.disabled=home.disabled=all.disabled;
      archive.querySelector('span').textContent=state.archived?'最近聊天':'已归档';
      archive.querySelector('use').setAttribute('href',state.archived?'#i-chat':'#i-archive');
    };
  }
  function initModels() {
    const dialog=$('model-sheet'), panel=$('model-options');
    $('model').parentElement.append(dialog);
    // Capture before focus moves to the button. Blurring the textarea can
    // dismiss the keyboard before click, especially on Android.
    let openedWithKeyboard;
    const keyboard=()=>document.body.classList.contains('keyboard-open');
    $('model').addEventListener('pointerdown',()=>{openedWithKeyboard=keyboard();},true);
    $('model').addEventListener('pointercancel',()=>{openedWithKeyboard=undefined;});
    $('model').addEventListener('click',()=>{
      dialog.classList.toggle('from-keyboard',openedWithKeyboard ?? keyboard());
      openedWithKeyboard=undefined;
    },true);
    panel.prepend($('draft-mode'));
    for (const button of $('draft-mode').children) {
      button.onclick=()=>{
        if (!isNew() || state.pending) return;
        draftMode=button.dataset.mode;
        for (const item of $('draft-mode').children) item.setAttribute('aria-pressed',String(item===button));
        draw();
        fitMenu();
      };
    }
    // In the centered dialog only the list scrolls. Keep the active choice in view.
    $('model-list').addEventListener('focusin',event=>{
      if (dialog.open) event.target.scrollIntoView?.({block:'nearest'});
    });
    $('model-done').onclick=()=>closeMenu(true);
    dialog.addEventListener('cancel',event=>{event.preventDefault();closeMenu(true);});
    dialog.addEventListener('click',event=>{
      if (event.target===dialog || event.target===panel) closeMenu(true);
    });
  }
  function init() {
    phone.initOutputs();
    phone.initAttachments();
    home = make('div', undefined, 'phone-home');
    $('project-home').before(home);
    const hello=make('span',undefined,'mobile-greeting');
    hello.append(greeting=make('span'),subheading=make('span'));
    document.querySelector('.welcome').append(hello);
    document.addEventListener('visibilitychange',()=>{if (!document.hidden) updateGreeting();});
    $('mobile-open').after($('quick-new'));
    $('brand-text').textContent = '我的电脑';
    const profile=make('div');
    profile.id='profile';
    profile.append(document.querySelector('#profile .avatar'),document.querySelector('#profile .account-text'));
    $('profile').replaceWith(profile);
    all=actionButton('全部项目','folder','side-item',()=>filterProject(''));
    $('find').after(all);
    pinned=make('section',undefined,'pinned');
    $('project-section').before(pinned);
    destination=actionButton('选择项目','down','phone-destination',()=>openPicker('target'));
    destination.append(destination.querySelector('svg'));
    destination.setAttribute('aria-haspopup','dialog');
    destination.id='phone-destination';
    $('prompt').after(destination);
    const folders=make('div',undefined,'phone-folders');
    folders.append($('start-root'));
    $('notice').before(folders);
    returnToWait = actionButton('查看等待发送的聊天','clock','side-item',()=>{
      if (state.pending || !phone.waitingThread) return;
      closeDrawer(); choose(phone.waitingThread);
    });
    returnToWait.hidden = true;
    $('back-to-run').after(returnToWait);
    initSidebar();
    projectTitle=actionButton('全部项目','down','phone-project-title',()=>openPicker('filter'));
    projectTitle.append(projectTitle.querySelector('svg'));
    projectTitle.setAttribute('aria-haspopup','dialog');
    const catalogTitle=make('h1','全部项目','phone-project-title');
    catalogTitle.id='catalog-title';
    $('quick-new').after(projectTitle,catalogTitle);
    headerAction('phone-search','搜索聊天','search',()=>openPicker('chat',state.filter)).setAttribute('aria-haspopup','dialog');
    const theme=$('theme');
    theme.classList.add('icon-button');
    theme.querySelector('span').className='sr';
    theme.title='切换外观';
    $('phone-search').after(theme);
    more=$('permission');
    more.classList.add('icon-button');
    more.setAttribute('aria-label','对话选项');
    more.querySelector('span').className='sr';
    headerAction('phone-link','复制对话链接','share',copyLink).after(more.parentElement);
    files=actionButton('对话文件','book','',phone.listOutputs);
    files.id='file-list';
    files.setAttribute('aria-haspopup','dialog');
    files.hidden=true;
    more.addEventListener('click',updateFiles);
    pin=actionButton('置顶','pin','',()=>{
      if(!state.id) return;
      if(pins.has(state.id)) pins.delete(state.id);
      else pins.add(state.id);
      try {localStorage.setItem('phone-pins',JSON.stringify([...pins]));} catch {}
      closeMenu();listView();
    });
    permissionAction = actionButton('控制此对话','pen','',()=>{
      closeMenu();
      if (active()) void change('release');
      else void authorize(false);
    });
    $('scope-card').append(
      pin,files,
      actionButton('在项目中查看','folder','',()=>{closeMenu();filterProject(state.details?.project || '');}),
      permissionAction
    );
    initModels();
    const indicator = make('div',undefined,'phone-hint');
    indicator.append(icon('monitor'), caption=make('span'));
    pending = actionButton('取消等待','close','',()=>void change('cancel'));
    indicator.append(pending);
    $('notice').after(indicator);
    sheet = $('phone-confirm');
    $('confirm-cancel').onclick = () => sheet.close();
    $('confirm-ok').onclick = () => confirmChoice(dialogIntent.action);
    $('confirm-wait').onclick = () => confirmChoice('wait');
    sheet.addEventListener('click',e=>{
      if(e.target===sheet && e.clientY<sheet.getBoundingClientRect().top) sheet.close();
    });
    document.addEventListener('keydown',event=>{
      if (sheet.open && event.key==='Enter' && event.repeat) event.preventDefault();
    });
    // Pairing can finish before the deferred UI scripts. Set the initial view
    // before revealing it, without waiting for the project or thread requests.
    projects();
    $('pair-page')?.remove();
    document.body.classList.remove('locked');
  }
  function sync(page) {
    phone.controlled = page.controlled;
    phone.waitingThread = page.waitingThread;
    access = page.access || '';
    const previous = delivery;
    delivery = page.delivery && {...page.delivery,id:state.id};
    if (delivery?.phase==='sent') phone.restoreAttachments(delivery);
    if (delivery?.phase==='sent' && previous?.requestId===delivery.requestId &&
        ['waiting','sending'].includes(previous.phase)) note('已发送到原对话。');
    if (delivery?.phase==='failed' && failedId!==delivery.requestId) {
      failedId=delivery.requestId;
      if (!$('prompt').value) $('prompt').value=delivery.text || '';
      const missing=delivery.files?.length && !phone.restoreAttachments(delivery);
      note((delivery.error || '未收到回执，请先检查原对话。')+(missing?' 如需重发，请重新添加附件。':''), delivery.code);
      fitPrompt();
    }
  }
  function ask(action,heading,description,label,extra={}) {
    if (sheet.open || (!state.details && action!=='create')) return;
    closeMenu();
    dialogIntent = {action,id:state.id,generation:state.generation,text:$('prompt').value,files:phone.attachmentKey(),...extra};
    $('confirm-heading').textContent = heading;
    $('confirm-title').textContent = action==='create'?root().label:state.details.title;
    show($('confirm-access'),action==='create' && draftMode==='work' && Boolean(root()?.canCreateWritable));
    $('project-write').checked=false;
    const count=phone.selectedFiles().length;
    $('confirm-info').textContent = description + (count && (action!=='select' || extra.andSend) ?
      ' 本次将附带 '+count+' 个文件。' : '');
    $('confirm-ok').textContent = label;
    show($('confirm-wait'),Boolean(extra.wait));
    $('confirm-cancel').textContent = action==='fork' ? '返回编辑' : '取消';
    sheet.showModal();
  }
  function confirmChoice(action) {
    const intent = dialogIntent;
    sheet.close();
    if (!intent || intent.generation!==state.generation || intent.id!==state.id || state.pending ||
        intent.text!==$('prompt').value || intent.files!==phone.attachmentKey()) return;
    if (action==='create') {
      if (isNew() && intent.project===state.start && intent.root===state.root) {
        const write=draftMode==='work' && root()?.canCreateWritable && $('project-write').checked;
        void submit('create',write ? 'workspace-write':'read-only');
      }
    } else if (action==='select') void change('select',intent);
    else if (active()) void submit(action);
  }
  async function authorize(andSend) {
    if (state.pending || !state.id || !state.details?.ready || state.details.archived) return;
    const generation=state.generation;
    state.pending=true; controls();
    try {
      const scope=await api(threadPath()+'/scope',{});
      if (generation!==state.generation) return;
      const copyOnly=scope.access==='copy-only';
      const message = copyOnly ? '无法确认原对话权限，只能在只读副本中继续，原对话不会被改动。' :
        scope.access==='danger-full-access' ? '此对话具有电脑完整访问权限。发送的指令可能修改项目外的文件、执行命令或访问网络。仅在你信任这台手机时允许。' :
        '电脑上的权限为' + accessNames[scope.access] + '。指令将使用本机 Codex 额度。';
      ask('select','允许控制这条对话？',message+' 授权有效期为 1 小时。', andSend && !desktopBusy() && !copyOnly ?
        '确认并发送' : andSend ? '确认并选择发送方式' : '确认控制',{access:scope.access,andSend});
    } catch (error) { note(error.message); }
    finally { state.pending=false;controls(); }
  }
  async function change(action,intent) {
    if (state.pending) return;
    const id=state.id, generation=state.generation;
    state.pending=true; controls();note();
    let next=false;
    try {
      const result=await api(threadPath()+'/'+action,action==='cancel' ? {requestId:delivery?.requestId} :
        {confirm:id, access:intent?.access});
      if (state.generation!==generation) return;
      if (action==='cancel') {
        $('prompt').value = delivery?.text || $('prompt').value;
        const missing=delivery?.files?.length && !phone.restoreAttachments(delivery);
        note(missing?'已取消等待，请重新添加附件。':'已取消等待，草稿已保留。');
      } else {
        phone.controlled=action==='select' ? id : null;
        access=result.access || '';
        next=Boolean(intent?.andSend);
        if(action==='release') note('已关闭控制，已启动的任务仍会继续。');
      }
      delivery=undefined;
      phone.waitingThread=null;
    } catch (error) { note(error.message); }
    finally {
      state.pending=false;controls();fitPrompt();
      if (next) void submit();
      else void loadHistory(false,{quiet:true,followUp:true});
    }
  }
  function updateFiles() {
    if (!$('scope-card').hidden) {
      show(files,state.current.some(turn=>turn.messages.some(message=>message.outputs?.length)));
    }
  }
  function projects(project) {
    drawPins();
    const fresh=isNew();
    $('codex').classList.toggle('fresh',fresh);
    document.body.classList.toggle('phone-fresh',fresh);
    show($('quick-new'),!fresh);
    show($('phone-link'),Boolean(state.id));
    const catalog=!state.id && !project && !fresh;
    show($('phone-search'),fresh || Boolean(project));
    show($('theme'),fresh);
    show($('draft-mode'),fresh);
    show(projectTitle,Boolean(project));
    if (project) projectTitle.querySelector('span').textContent=project.name;
    show($('catalog-title'),catalog);
    show(home,catalog);
    $('new').setAttribute('aria-current',String(fresh));
    if (fresh) updateGreeting();
    draw();
    if (!catalog) return;
    const search = actionButton('搜索项目或目录','search','phone-search',() => openPicker('filter'));
    const items = [search];
    for (const kind of ['project','folder']) {
      const list = state.projects.filter(p => p.kind === kind);
      if (!list.length) continue;
      items.push(make('h2', (kind === 'project' ? '本机项目' : '其他目录') + ' · ' + list.length));
      for (const item of list) {
        const row = actionButton(item.name, 'folder', 'phone-project', () => filterProject(item.id));
        row.title = item.roots.map(r => r.label).join(' · ');
        row.append(make('small', String(state.archived ? item.archived : item.active)),icon('right'));
        items.push(row);
      }
    }
    if (state.ready && !state.projects.length) items.push(make('p','暂时没有项目。'));
    home.replaceChildren(...items);
  }
  function draft() {
    const entered=Boolean($('prompt').value.trim() || phone.attachmentKey());
    const ready=state.ready && (isNew() ? root()?.ready : state.id && state.details?.ready && !state.details?.archived);
    const running=state.running && active();
    $('send').disabled=Boolean(!ready || state.pending || !entered || phone.blockedImages() || waiting() || (state.running && !active()));
    const label=state.pending ? '处理中' : running ? '补充指令' : '发送';
    $('send').setAttribute('aria-label',label);
    $('send').title=label;
    $('composer').classList.toggle('has-steer',Boolean(running && entered));
    show($('stop'),Boolean(running));
  }
  function draw() {
    if (!more) return;
    const target=state.details, own=active(), editable=Boolean(state.id && target?.ready && !target.archived);
    const hold=waiting(), busy=desktopBusy() && !state.running;
    show($('target'),false);
    const fresh=isNew();
    destination.disabled=all.disabled=state.pending || !state.ready;
    phone.sidebarState();
    const project=group(state.start)?.name || '选择项目';
    destination.querySelector('span').textContent=(draftMode==='chat' ? '只读 · ' : '')+project;
    destination.setAttribute('aria-label','选择项目，当前为'+project);
    destination.title=root()?.label || '选择项目';
    show(destination,fresh);
    projectTitle.disabled=$('phone-search').disabled=$('find').disabled;
    show(returnToWait,Boolean(phone.waitingThread && phone.waitingThread!==state.id));
    show(more,Boolean(state.id && target));
    show(permissionAction,editable);
    more.querySelector('use').setAttribute('href','#i-more');
    more.title='对话选项';
    updateFiles();
    $('scope-heading').textContent=[target?.projectName,own ? accessNames[access] || '已控制' : '仅查看'].filter(Boolean).join(' · ');
    $('scope-info').textContent=own ? '使用电脑上的 Codex 额度' : editable ? '首次发送前需确认权限' : '当前对话仅可查看';
    permissionAction.disabled=Boolean(state.pending || hold);
    permissionAction.querySelector('span').textContent=own ? '关闭控制' : '控制此对话';
    permissionAction.querySelector('use').setAttribute('href',own ? '#i-close' : '#i-pen');
    show($('disclaimer'),false);
    $('composer').classList.toggle('phone-editing',editable || fresh);
    $('prompt').disabled=!(editable || fresh) || !state.ready || (state.running && !own);
    $('prompt').readOnly=Boolean(state.pending || hold);
    $('prompt').placeholder=hold ? '正在等待电脑释放对话' : state.running ? '补充指令' :
      fresh && draftMode==='chat' ? '询问 Codex（只读）' : '询问 Codex';
    $('model').disabled ||= Boolean(hold);
    $('tools').disabled ||= Boolean(hold || $('prompt').disabled);
    phone.renderAttachments();
    show(document.querySelector('.model-setting'),!state.running);
    show(pending,Boolean(hold));
    pending.disabled=Boolean(state.pending || delivery?.phase==='sending');
    const count=delivery?.files?.length;
    const detail=fresh && !root()?.ready && state.ready ? '请选择可用的项目目录' : hold ? delivery.phase==='sending' ? '正在提交到原对话…' : '等待电脑释放 · ' + (count ? count+' 个附件 · ':'') + delivery.text :
      busy ? state.desktopRunning ? '电脑正在处理 · 可在副本中继续' : '原对话被占用 · 可在副本中继续' :
      target?.archived ? '已归档 · 仅查看' : target && !target.ready ? '原目录不可用 · 仅查看' :
      own && access==='copy-only' ? '仅可在只读副本中继续' : '';
    show(caption.parentNode,Boolean(detail && (state.id || fresh)));
    if (caption.textContent!==detail) caption.textContent=detail;
    caption.parentNode.classList.toggle('waiting',Boolean(hold));
    draft();
  }
  function offerCopy(canWait,detail) {
    ask('fork',canWait ? '电脑仍占用这条对话' : '在只读副本中继续？',
      (detail || '桌面空闲时也可能保留写入锁。') + ' 副本从最近完成的一轮继续，不会写回原对话。' +
      (canWait ? ' 如果选择等待，电脑会在授权到期前、原对话释放后尝试发送一次。' : ''),
      '立即在只读副本发送',{wait:canWait});
  }
  async function submit(choice,newAccess) {
    if (state.pending || $('send').disabled || (!state.id && !isNew())) return;
    const creating=isNew();
    if (creating && !choice) {
      if(phone.waitingThread || state.runningThread) return note('请先完成正在运行或等待发送的消息。');
      return ask('create','在「'+group(state.start).name+'」新建聊天？',
        (draftMode==='chat' ? '此聊天只读' : '默认只读')+'，使用电脑上的 Codex 额度。确认后发送第一条消息，此设备可控制这条新对话 1 小时。','新建并发送',
        {project:state.start,root:state.root});
    }
    if (!creating && !active()) return authorize(true);
    if (!choice && !state.running) {
      if (access==='copy-only') return offerCopy(false,'未能核对原对话权限。');
      if (desktopBusy()) return offerCopy(true);
    }
    if (choice && state.running) { note('对话已开始运行，草稿没有发出。');return; }
    const attachments=phone.selectedFiles();
    const text=$('prompt').value.trim() || '请查看附件。';
    const action=choice || (state.running ? 'steer' : 'messages');
    const data={text};
    if (creating) Object.assign(data,{project:state.start,root:state.root,confirm:state.start+'/'+state.root,access:newAccess});
    else if (choice) data.confirm=state.id;
    if (action==='steer') data.turnId=state.current.at(-1)?.id;
    else if (state.modelKey===draftKey() && (state.modelWanted || state.effortWanted)) {
      data.model=state.modelWanted || baselineModel();
      if (state.effortWanted) data.effort=state.effortWanted;
    }
    const key=state.id+'/'+action, payload=JSON.stringify([data,phone.attachmentKey()]), last=state.requests.get(key);
    if (attachments.length) data.attachments=attachments;
    data.requestId=last?.payload===payload ? last.id : crypto.randomUUID();
    state.requests.set(key,{id:data.requestId,payload});
    state.pending=true;controls();note();
    try {
      const receipt=await api(creating?'threads':threadPath()+'/'+action,data);
      if (!receipt.id || (creating ? !receipt.turnId : action==='fork' ? !receipt.forked || receipt.id===state.id : receipt.id!==state.id)) {
        throw Error('请核对发送结果。');
      }
      state.requests.delete(key);
      phone.sentAttachments(data.requestId,receipt.waiting);
      $('prompt').value='';
      delivery=undefined;
      if (receipt.waiting) {
        phone.waitingThread=state.id;
        delivery={id:state.id,text,files:attachments.map(f=>f.name),phase:'waiting',requestId:data.requestId};
        void loadHistory(false,{quiet:true,followUp:true});
      } else if (receipt.steered) note('已补充到当前任务。');
      else {
        if (creating || receipt.forked) {
          phone.controlled=receipt.id;
          access=receipt.access || 'read-only';
        }
        choose(receipt.id,null,{...receipt,text,files:attachments.map(f=>f.name)});
        if (receipt.forked) note('已在只读副本发送，原对话保持不变。');
        else if (access==='danger-full-access' && receipt.sandbox!=='dangerFullAccess') {
          note(receipt.sandbox==='readOnly' ? '电脑以只读权限恢复了原对话。' : '电脑以项目可写权限恢复了原对话。');
        }
        void refreshList();
      }
    } catch (error) {
      if (error.code==='grant_required') phone.controlled=null;
      if (action==='messages' && error.code==='thread_busy') offerCopy(true);
      else if (action==='messages' && ['sandbox_mismatch','desktop_queue','resume_unavailable'].includes(error.code)) offerCopy(false,error.message);
      else note(error.message,error.code);
      if (creating) void refreshList();
      else void loadHistory(false,{quiet:true,followUp:true});
    } finally { state.pending=false;controls();fitPrompt(); }
  }
  return {init,layout,isNew,start,browse,home:projects,draft,controls:draw,submit,sync,userBubble,isPinned:id=>pins.has(id)};
})());

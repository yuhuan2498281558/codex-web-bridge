'use strict';
const $ = id => document.getElementById(id);
const make = (tag, text, css) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (css) node.className = css;
  return node;
};
const option = (value, text) => Object.assign(make('option', text), { value });
const show = (node, visible) => { node.hidden = !visible; };
const titleOf = thread => thread ? (thread.isFork ? '续写副本 · ' : '') + thread.title : '新对话';
const markdown = window.markdownit?.({ html: false, linkify: true });
const formats = typeof rich === 'undefined' ? null : rich;
if (formats) markdown?.use(formats.mathRules);
if (markdown) {
  const validate = markdown.validateLink;
  markdown.validateLink = href => /^file:\/\/\/[^/]/i.test(href) || validate(href);
}
const markdownTags = new Set('p h1 h2 h3 h4 h5 h6 hr br em strong s ul ol li blockquote table thead tbody tr th td a'.split(' '));
const state = { tab: 'codex', id: null, generation: 0, listGeneration: 0, liveRevision: 0,
  running: false, desktopRunning: false, desktopAttached: false, pending: false,
  ready: false, projects: [], threads: [], current: [], cursor: null, more: null,
  signature: '', fork: null, archived: false, filter: '', start: '', root: '', total: 0, details: null,
  draft: new Map(), catalogLoaded: false, models: [], modelBaseline: '', modelWanted: '',
  modelKey: '', modelRequest: 0, modelError: false };
const turnViews = new Map();
let feed, feedRetryAt = 0, historyLoad, olderLoad, lastHistoryAt = 0;

async function api(path, data, signal) {
  const headers = { 'X-Chat-Bridge': '1' };
  const options = { headers, credentials: 'same-origin', cache: 'no-store', signal };
  if (data !== undefined) {
    options.method = 'POST';
    options.body = JSON.stringify(data);
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(new URL('api/' + path, document.baseURI), options);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(result.error || '暂时无法连接，请稍后再试。'),
    { code: result.code });
  return result;
}
const threadPath = (id = state.id) => 'threads/' + encodeURIComponent(id);
const query = values => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value) params.set(key, value);
  const encoded = params.toString();
  return encoded ? '?' + encoded : '';
};
const group = id => state.projects.find(project => project.id === id);
const root = () => group(state.start)?.roots.find(folder => folder.id === state.root);
const draftKey = () => state.id ? 't:' + state.id : 'new:' + state.start + ':' + state.root;
const saveDraft = () => { state.draft.set(draftKey(), $('prompt').value); };
const restoreDraft = () => { $('prompt').value = state.draft.get(draftKey()) || ''; };
function note(value) { $('notice').textContent = value || ''; show($('notice'), Boolean(value)); }

function codeBlock(token) {
  const block = make('div', undefined, 'code-block');
  const head = make('div', undefined, 'code-head');
  const copy = make('button', '复制代码');
  copy.type = 'button';
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(token.content);
      copy.textContent = '已复制';
    } catch {
      copy.textContent = '请选中后复制';
    }
  });
  head.append(make('span', token.info.trim().split(/\s+/, 1)[0] || '代码'), copy);
  const pre = make('pre');
  pre.tabIndex = 0;
  pre.setAttribute('aria-label', '代码，可横向滚动');
  pre.append(make('code', token.content));
  block.append(head, pre);
  return block;
}

function localFile(href) {
  try {
    if (/^file:\/\/\/[^/]/i.test(href)) href = new URL(href).pathname;
    else if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(href)) return null;
    const path = decodeURIComponent(href.split('#', 1)[0]).replace(/:\d+(?::\d+)?$/, '');
    return path && (/^(?:\/|\.\.?\/)/.test(path) || /\.[a-z\d]{1,12}$/i.test(path)) ? path : null;
  } catch { return null; }
}

function fileLink(thread, path, label) {
  const node = make('button', label, 'local-reference download-reference');
  node.type = 'button';
  node.title = '下载本机文件';
  node.addEventListener('click', async () => {
    node.disabled = true;
    note('正在从 Mac 下载文件…');
    try {
      const response = await fetch(new URL('api/' + threadPath(thread) + '/download', document.baseURI), {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'X-Chat-Bridge': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      });
      if (!response.ok) {
        const { error } = await response.json().catch(() => ({}));
        throw new Error(error || '文件下载失败，请稍后再试。');
      }
      const encoded = /filename\*=UTF-8''([^;]+)/i.exec(response.headers.get('Content-Disposition') || '')?.[1];
      if (!encoded || response.headers.get('content-type') !== 'application/octet-stream') {
        throw new Error('本机没有返回可下载的文件。');
      }
      const url = URL.createObjectURL(await response.blob());
      const anchor = make('a');
      anchor.href = url;
      anchor.download = decodeURIComponent(encoded);
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      note('文件已交给浏览器下载。');
    } catch (error) { note(error.message); }
    finally { node.disabled = false; }
  });
  return node;
}

function appendMarkdown(parent, tokens, thread) {
  // Render only known Markdown nodes. Conversation text never becomes raw HTML.
  const stack = [parent];
  for (const token of tokens) {
    if (token.hidden) continue;
    const container = stack.at(-1);
    if (token.type === 'inline') appendMarkdown(container, token.children || [], thread);
    else if (token.type === 'text') container.append(token.content);
    else if (token.type === 'softbreak') container.append(' ');
    else if (token.type === 'code_inline') container.append(make('code', token.content));
    else if (token.type === 'math_inline' || token.type === 'math_block') {
      container.append(formats.equation(token.content, { ...token.meta, block: token.type === 'math_block' }));
    } else if (token.type === 'fence' || token.type === 'code_block') {
      const language = token.info.trim().split(/\s+/, 1)[0].toLowerCase();
      if (language === 'mermaid' && formats) container.append(formats.diagram(token.content, codeBlock(token)));
      else if (language === 'math' && formats) container.append(formats.equation(token.content, { display: true, block: true }));
      else container.append(codeBlock(token));
    }
    else if (token.type === 'image') {
      const label = '［图片' + (token.content ? '：' + token.content : '') + '］';
      const path = thread && localFile(token.attrGet('src') || '');
      container.append(path ? fileLink(thread, path, label) : label);
    }
    else if (markdownTags.has(token.tag)) {
      if (token.nesting < 0) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      let node = make(token.tag);
      if (token.tag === 'a') {
        const href = token.attrGet('href') || '';
        if (/^https?:\/\//i.test(href)) {
          node.href = href;
          node.target = '_blank';
          node.rel = 'noopener noreferrer';
        } else {
          const path = thread && localFile(href);
          node = path ? fileLink(thread, path) : make('span', undefined, 'local-reference');
          if (href && !path) node.title = href;
        }
      }
      if (token.tag === 'ol' && /^\d+$/.test(token.attrGet('start'))) node.start = Number(token.attrGet('start'));
      if (token.tag === 'th' || token.tag === 'td') {
        const align = /^text-align:(right|center)$/.exec(token.attrGet('style'));
        if (align) node.classList.add('align-' + align[1]);
      }
      if (token.tag === 'table') {
        const scroll = make('div', undefined, 'table-scroll');
        scroll.tabIndex = 0;
        scroll.setAttribute('aria-label', '表格，可横向滚动');
        scroll.append(node);
        container.append(scroll);
      } else container.append(node);
      if (token.nesting > 0) stack.push(node);
    }
  }
}

function messageContent(message, thread) {
  if (message.role !== 'assistant' || !markdown) return make('div', message.text, 'text');
  const node = make('div', undefined, 'text markdown');
  appendMarkdown(node, markdown.parse(message.text, {}), thread);
  return node;
}

// Keep items missing from either snapshot, placing new items relative to shared IDs.
function mergeOrdered(previous, incoming, combine) {
  const known = new Set(previous.map(item => item.id));
  const updated = new Map(incoming.map(item => [item.id, item]));
  const inserts = new Map();
  let anchor = null;
  for (let i = incoming.length - 1; i >= 0; i--) {
    const item = incoming[i];
    if (known.has(item.id)) anchor = item.id;
    else {
      if (!inserts.has(anchor)) inserts.set(anchor, []);
      inserts.get(anchor).push(item);
    }
  }
  return [...previous.flatMap(item => [...(inserts.get(item.id)?.reverse() || []),
    updated.has(item.id) ? combine(item, updated.get(item.id)) : item]), ...(inserts.get(null)?.reverse() || [])];
}

const terminal = turn => ['completed', 'failed', 'interrupted'].includes(turn?.status);
function mergeTurn(previous, next, stale = false) {
  const leanPrevious = terminal(previous) && !terminal(next) || stale && !terminal(next);
  let messages = mergeOrdered(previous.messages, next.messages, (before, after) => {
    if (after.role === 'assistant') {
      if (before.text.startsWith(after.text) && (leanPrevious || !terminal(next) || terminal(previous))) return before;
      if (after.text.startsWith(before.text)) return after;
    }
    return leanPrevious ? before : after;
  });
  if (messages.some(message => message.role === 'user' && message.id !== 'pending-user')) {
    messages = messages.filter(message => message.id !== 'pending-user');
  }
  return { ...(leanPrevious ? previous : next), messages };
}

function applyProgress(frame, first) {
  if (!Array.isArray(frame.turns)) return;
  const previous = state.current.at(-1), latest = frame.turns.at(-1);
  const reconcile = first || latest?.id !== previous?.id || terminal(latest) && !terminal(previous)
    || state.running && !frame.running || state.desktopRunning && !frame.desktopRunning;
  state.liveRevision++;
  state.current = mergeOrdered(state.current.filter(turn => turn.id !== 'pending-turn'), frame.turns, mergeTurn);
  state.running = Boolean(frame.running);
  setDesktopStatus(frame);
  render();
  if (reconcile) void loadHistory(false, { quiet: true, followUp: true });
}

function setDesktopStatus(frame) {
  const attached = state.desktopAttached;
  state.desktopAttached = frame.desktopAttached ?? attached;
  state.desktopRunning = Boolean(frame.desktopRunning);
  if (attached && frame.desktopAttached === false && state.fork && state.fork === state.id) {
    state.fork = null;
    note('原对话已释放。可以发送保留的消息。');
  }
}

function stopFeed() {
  if (!feed) return;
  const before = feed;
  feed = undefined;
  before.controller.abort();
}

function connectFeed() {
  if (feed || Date.now() < feedRetryAt || document.hidden || state.tab !== 'codex' ||
      !state.id || !state.ready || typeof TextDecoder !== 'function') return;
  const connection = { controller: new AbortController(), generation: state.generation, open: false };
  feed = connection;
  const url = new URL('api/' + threadPath() + '/live', document.baseURI);
  const stillHere = () => feed === connection && state.generation === connection.generation;
  void (async () => {
    try {
      const response = await fetch(url, { headers: { 'X-Chat-Bridge': '1' }, cache: 'no-store',
        credentials: 'same-origin', signal: connection.controller.signal });
      if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('application/x-ndjson')) {
        throw new Error('Live updates unavailable');
      }
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let buffer = '';
      while (stillHere()) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (let boundary; (boundary = buffer.indexOf('\n')) !== -1;) {
          const line = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 1);
          if (!stillHere()) return;
          if (!line) continue;
          const frame = JSON.parse(line);
          if (frame.type !== 'snapshot') continue;
          const first = !connection.open;
          connection.open = true;
          applyProgress(frame, first);
        }
        if (buffer.length > 6000000) throw new Error('Live update too large');
      }
    } catch {
      // Ordinary history polling resumes if the live connection drops.
    } finally {
      connection.controller.abort();
      if (stillHere()) {
        feed = undefined;
        feedRetryAt = Date.now() + 3800;
      }
    }
  })();
}

function modelMenu() {
  const baseline = (state.id ? state.details?.model : null) || state.modelBaseline;
  const label = state.models.find(model => model.id === baseline)?.label || baseline;
  const normal = state.id ? '沿用当前模型' : '使用项目默认模型';
  $('model').replaceChildren(option('', label ? normal + ' · ' + label : normal),
    ...state.models.map(model => option(model.id, model.label)));
  $('model').value = state.modelWanted;
  $('model-hint').textContent = state.modelError ? '模型列表暂不可用' : '从下一条消息生效';
}

async function refreshModels(force = false) {
  if (!state.ready || (!state.id && !root()?.ready)) return;
  const key = draftKey();
  if (key === state.modelKey && !force) return;
  if (key !== state.modelKey) {
    state.models = []; state.modelBaseline = ''; state.modelWanted = ''; state.modelError = false;
  }
  state.modelKey = key;
  const request = ++state.modelRequest;
  const params = state.id ? { thread: state.id } : { project: state.start, root: state.root };
  modelMenu(); controls();
  try {
    const catalog = await api('models' + query(params));
    if (request !== state.modelRequest || key !== draftKey()) return;
    state.models = catalog.models;
    state.modelBaseline = catalog.current;
    if (!state.models.some(model => model.id === state.modelWanted)) state.modelWanted = '';
    state.modelError = false;
  } catch {
    if (request !== state.modelRequest || key !== draftKey()) return;
    state.modelError = true;
    state.models = [];
    state.modelWanted = '';
  }
  modelMenu(); controls();
}

function controls() {
  const target = state.id ? state.details : root();
  const canSend = state.ready && !state.pending && target?.ready;
  $('send').disabled = !canSend || state.running || !$('prompt').value.trim();
  $('prompt').disabled = !canSend;
  $('new').disabled = state.pending || !state.ready;
  $('projects').disabled = state.pending;
  $('archive').disabled = state.pending;
  $('start-project').disabled = state.pending;
  $('start-root').disabled = state.pending;
  $('model').disabled = !canSend || !state.models.length || state.modelKey !== draftKey();
  $('older').disabled = state.pending;
  $('fork').disabled = !canSend || !$('prompt').value.trim();
  show($('target'), !state.id);
  show($('fork-choice'), state.id !== null && state.fork === state.id);
  $('fork-hint').textContent = state.desktopRunning
    ? '本机仍在运行，可等这一轮结束并释放原对话。输入会保留。'
    : '桌面打开对话时也可能保留写入权。可关闭桌面里的原对话后重试，或用已完成的上下文在副本中继续。';
  show($('stop'), state.running);
  $('run').textContent = state.desktopRunning ? '本机处理中' : state.running ? '正在运行' : '本机已打开';
  show($('run'), state.running || state.desktopRunning || state.desktopAttached);
  $('composer').classList.toggle('is-running', state.running);
  const sendLabel = state.details?.archived ? '恢复归档并发送' : '发送';
  $('send').setAttribute('aria-label', sendLabel);
  $('send').textContent = (state.details?.archived && mobile.matches ? '恢复并发送' : sendLabel) + ' ↗';
  $('scope').textContent = !target ? (state.id ? '正在读取对话目录…' : '先选择项目目录')
    : !target.ready ? '原目录不可用 · 仅查看历史'
      : (target.write ? 'Mac · 可修改项目文件' : 'Mac · 文件只读') + (!state.id && target.label ? ' · ' + target.label : '');
}

function menus() {
  const projectFilter = $('projects'), chooseProject = $('start-project');
  const projectGroups = make('optgroup'); projectGroups.label = 'Codex 登记项目';
  const folderGroups = make('optgroup'); folderGroups.label = '从历史识别的目录';
  const pickProject = make('optgroup'); pickProject.label = projectGroups.label;
  const pickFolder = make('optgroup'); pickFolder.label = folderGroups.label;
  for (const project of state.projects) {
    const count = state.archived ? project.archived : project.active;
    (project.kind === 'project' ? projectGroups : folderGroups).append(
      option(project.id, project.name + ' (' + count + ')'));
    if (project.roots.some(folder => folder.ready)) {
      (project.kind === 'project' ? pickProject : pickFolder).append(option(project.id, project.name));
    }
  }
  projectFilter.replaceChildren(option('', '全部项目和聊天'), projectGroups, folderGroups);
  projectFilter.value = state.filter;
  chooseProject.replaceChildren(pickProject, pickFolder);
  chooseProject.value = state.start;
  const folders = group(state.start)?.roots || [];
  $('start-root').replaceChildren(...folders.map(folder => {
    const item = option(folder.id, folder.label + (folder.ready ? folder.write ? '' : '（只读）' : '（不可用）'));
    item.disabled = !folder.ready;
    return item;
  }));
  $('start-root').value = state.root;
  show($('start-root'), folders.length > 1);
}

function listView() {
  const list = $('threads');
  list.replaceChildren();
  for (const thread of state.threads) {
    const title = titleOf(thread), button = make('button', undefined, 'thread');
    button.type = 'button'; button.title = title + (thread.workspace ? '\n' + thread.workspace : '');
    button.append(make('span', title, 'thread-title'));
    if (!state.filter && thread.projectName) button.append(make('small', thread.projectName));
    button.setAttribute('aria-current', thread.id === state.id ? 'true' : 'false');
    button.addEventListener('click', () => {
      if (!state.pending) { closeDrawer(); choose(thread.id); }
    });
    list.append(button);
  }
  $('count').textContent = (state.archived ? '归档' : '聊天') + ' · ' + state.total;
  show($('more-threads'), Boolean(state.more));
}

const nearLatest = panel => panel.scrollHeight - panel.scrollTop - panel.clientHeight < 100;
function syncLatestButton() {
  show($('latest'), Boolean(state.id && state.current.length && !nearLatest($('history'))));
}
function render() {
  const turns = state.current;
  const downloadThread = state.details?.download ? state.id : null;
  const signature = JSON.stringify([state.running, state.desktopRunning, downloadThread, turns]);
  controls();
  if (signature === state.signature) return;
  state.signature = signature;
  const panel = $('history'), anchor = nearLatest(panel);
  const messages = $('messages'), rows = [];
  const displayed = new Set(turns.map(turn => turn.id));
  for (const key of turnViews.keys()) if (!displayed.has(key)) turnViews.delete(key);
  if (!turns.length) {
    const empty = make('div', undefined, 'empty');
    empty.append(make('span', '↗', 'empty-mark'),
      make('h2', state.id ? '还没有可显示的消息' : '在网页继续本机项目'),
      make('p', state.id ? '可读取的历史会显示在这里。' : '打开一条旧对话，或选择项目开始新对话。'));
    rows.push(empty);
  }
  for (const turn of turns) {
    const version = JSON.stringify([downloadThread, turn]);
    const previous = turnViews.get(turn.id);
    if (previous?.version === version) {
      rows.push(previous.node);
      continue;
    }
    const node = make('div');
    for (const message of turn.messages) {
      if (!message.text) continue;
      if (message.role === 'activity') {
        node.append(make('p', message.text, 'activity'));
        continue;
      }
      const role = message.role === 'user' ? '你' : 'Codex';
      const article = make('article', undefined, 'message ' + message.role);
      article.append(make('span', role, 'speaker'), messageContent(message, downloadThread));
      node.append(article);
    }
    if (turn.error || turn.status === 'interrupted' || turn.status === 'failed') {
      node.append(make('p', turn.error || (turn.status === 'interrupted' ? '这一轮已停止。' : '这一轮未完成。'), 'notice'));
    } else if (turn.status === 'awaitingStatus') {
      node.append(make('p', '尚未收到本机的结束状态。', 'notice'));
    }
    turnViews.set(turn.id, { version, node });
    rows.push(node);
  }
  if (state.running) rows.push(make('p', '本机正在处理，网页会同步正在生成的回复。', 'working'));
  else if (state.desktopRunning) rows.push(make('p', '本机 Codex 正在处理，网页会同步已写出的进度。', 'working'));
  const desired = new Set(rows);
  for (const child of [...messages.children]) if (!desired.has(child)) child.remove();
  rows.forEach((row, index) => {
    if (messages.children[index] !== row) messages.insertBefore(row, messages.children[index] || null);
  });
  if (anchor) panel.scrollTop = panel.scrollHeight;
  syncLatestButton();
}

async function refreshList(append = false) {
  const version = ++state.listGeneration;
  const url = 'threads' + query({ project: state.filter, q: $('search').value.trim(),
    archived: state.archived ? '1' : '', cursor: append ? state.more : '' });
  try {
    const page = await api(url);
    if (version !== state.listGeneration) return;
    const threads = append ? [...state.threads, ...page.threads] : page.threads;
    state.threads = [...new Map(threads.map(item => [item.id, item])).values()];
    state.more = page.cursor;
    state.total = page.total;
    listView();
  } catch (error) {
    if (version === state.listGeneration) note(error.message);
  }
}

let refreshing;
function refresh() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const [status, catalog] = await Promise.all([api('status'), api('projects?refresh=1')]);
      $('connection').textContent = '本机已连接';
      $('connection').className = 'connection online';
      $('workspace').textContent = '项目和聊天';
      state.ready = status.online;
      state.projects = catalog.projects;
      if (!group(state.filter)) state.filter = '';
      if (!group(state.start)?.roots.some(folder => folder.ready)) state.start = catalog.defaultProject;
      if (!root()?.ready) {
        const folders = group(state.start)?.roots || [];
        state.root = (folders.find(folder => folder.id === catalog.defaultRoot && folder.ready)
          || folders.find(folder => folder.ready))?.id || '';
      }
      menus();
      await refreshList();
      if (!state.catalogLoaded) {
        state.catalogLoaded = true;
        const fromLink = /^#thread=([a-f0-9-]{36})$/i.exec(location.hash);
        if (fromLink && !state.id) choose(fromLink[1]);
      }
      void refreshModels();
    } catch (error) {
      state.ready = false;
      $('connection').className = 'connection';
      $('connection').textContent = '本机暂未连接';
      note(error.message);
    } finally { controls(); }
  })().finally(() => { refreshing = undefined; });
  return refreshing;
}

function loadHistory(older = false, { quiet = false, followUp = false } = {}) {
  if (!state.id || !state.ready || (older && !state.cursor)) return;
  const existing = older ? olderLoad : historyLoad;
  if (existing) {
    if (followUp) {
      existing.followUp = true;
      existing.quiet &&= quiet;
    }
    return existing.promise;
  }
  const target = state.generation, revision = state.liveRevision;
  const requested = older ? state.cursor : null;
  const request = { controller: new AbortController(), quiet };
  if (older) olderLoad = request;
  else {
    historyLoad = request;
    lastHistoryAt = Date.now();
  }
  request.promise = (async () => {
    const page = await api(threadPath() + query({cursor: requested}), undefined, request.controller.signal);
    if (target !== state.generation || (older && state.cursor !== requested)) return;
    if (older) {
      const panel = $('history'), prevHeight = panel.scrollHeight, prevTop = panel.scrollTop;
      state.current = mergeOrdered(page.turns, state.current, mergeTurn);
      state.cursor = page.cursor;
      show($('older'), Boolean(state.cursor));
      render();
      panel.scrollTop = prevTop + panel.scrollHeight - prevHeight;
      syncLatestButton();
      return;
    }
    const stale = revision !== state.liveRevision;
    const ids = new Set(page.turns.map(turn => turn.id));
    const historyHasPending = ids.has('pending-turn');
    const previous = state.current.filter(turn => turn.id !== 'pending-turn' || historyHasPending);
    state.current = stale && !previous.some(turn => ids.has(turn.id))
      ? [...page.turns, ...previous]
      : mergeOrdered(previous, page.turns, (before, after) => mergeTurn(before, after, stale));
    if (state.current[0]?.id === page.turns[0]?.id || !previous.length) state.cursor = page.cursor;
    if (!stale) {
      state.running = Boolean(page.running);
      setDesktopStatus(page);
    }
    const changedModel = state.details?.model !== page.thread.model;
    state.details = page.thread;
    if (changedModel) modelMenu();
    header();
    show($('older'), Boolean(state.cursor));
    render();
  })().catch(error => {
    if (target === state.generation && !request.quiet) note(error.message);
  }).finally(() => {
    if (olderLoad === request) olderLoad = undefined;
    if (historyLoad !== request) return;
    historyLoad = undefined;
    if (request.followUp && !document.hidden && state.tab === 'codex') {
      void loadHistory(false, { quiet: request.quiet });
    }
  });
  return request.promise;
}

function header() {
  $('title').textContent = titleOf(state.details);
  const badges = [state.details?.projectName, state.details?.workspace, state.details?.archived ? '已归档' : null]
    .filter(Boolean);
  $('context').textContent = badges.length ? badges.join(' · ') : 'CODEX · 在本机运行';
}

function assignStart(id) {
  const folders = group(id)?.roots || [];
  const first = folders.find(folder => folder.ready);
  if (first) { state.start = id; state.root = first.id; }
}
function choose(id, selectProject) {
  stopFeed();
  feedRetryAt = 0;
  lastHistoryAt = 0;
  historyLoad?.controller.abort();
  olderLoad?.controller.abort();
  historyLoad = olderLoad = undefined;
  saveDraft();
  state.id = id || null; state.generation++; state.cursor = null;
  state.details = state.threads.find(thread => thread.id === state.id) || null;
  state.fork = null;
  state.running = false; state.desktopRunning = false; state.desktopAttached = false;
  state.current = []; state.signature = '';
  if (!id && selectProject) assignStart(selectProject);
  restoreDraft();
  const next = id ? '#thread=' + id : location.pathname + location.search;
  if (id || location.hash) window.history.replaceState(null, '', next);
  header();
  modelMenu();
  show($('older'), false);
  note();
  menus(); render(); listView();
  void refreshModels();
  if (id) void loadHistory()?.then(connectFeed);
}
function switchTab(tab) {
  closeDrawer();
  state.tab = tab;
  if (tab !== 'codex') stopFeed();
  document.body.classList.toggle('chat-tab-active', tab === 'chat');
  show($('mobile-open'), tab === 'codex');
  show($('codex'), tab === 'codex'); show($('chat'), tab === 'chat');
  $('codex-tab').setAttribute('aria-pressed', String(tab === 'codex'));
  $('chat-tab').setAttribute('aria-pressed', String(tab === 'chat'));
  if (tab === 'codex') { void refresh(); resumeSync(); }
}

const mobile = matchMedia('(max-width: 800px), (pointer: coarse) and (max-width: 1024px) and (max-height: 500px)');
const drawer = $('mobile-drawer');
const sidebar = $('sidebar');
const viewport = window.visualViewport;
let baselineHeight = 0, baselineWidth = 0, fitFrame = 0;

function closeDrawer() {
  if (drawer.open) drawer.close();
  $('mobile-open').setAttribute('aria-expanded', 'false');
}
function openDrawer() {
  if (!mobile.matches || drawer.open || state.tab !== 'codex') return;
  drawer.showModal();
  $('mobile-open').setAttribute('aria-expanded', 'true');
  $('mobile-close').focus({ preventScroll: true });
}
function fitViewport() {
  cancelAnimationFrame(fitFrame);
  if (!mobile.matches) return;
  const panel = $('history');
  const pinned = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 90;
  fitFrame = requestAnimationFrame(() => {
    if (!mobile.matches || (viewport && viewport.scale > 1.05)) return;
    const width = document.documentElement.clientWidth;
    const height = Math.round(viewport?.height || window.innerHeight);
    const top = Math.max(0, Math.round(viewport?.offsetTop || 0));
    const editing = document.activeElement?.matches('input:not([readonly]), textarea:not([readonly])');
    if (baselineWidth !== width) { baselineWidth = width; baselineHeight = height; }
    if (!editing || height > baselineHeight) baselineHeight = height;
    const occluded = Math.max(baselineHeight - height, window.innerHeight - height);
    document.body.classList.toggle('keyboard-open', Boolean(editing && occluded > 100));
    document.body.style.setProperty('--mobile-height', height + 'px');
    document.body.style.setProperty('--mobile-top', top + 'px');
    if (pinned && state.tab === 'codex') panel.scrollTop = panel.scrollHeight;
  });
}
function settleLayout() {
  const destination = mobile.matches ? drawer : $('sidebar-slot');
  if (sidebar.parentElement !== destination) {
    closeDrawer();
    destination.append(sidebar);
  }
  if (!mobile.matches) {
    document.body.classList.remove('keyboard-open');
    document.body.style.removeProperty('--mobile-height');
    document.body.style.removeProperty('--mobile-top');
  }
  fitViewport();
  controls();
}

$('mobile-open').addEventListener('click', openDrawer);
$('mobile-close').addEventListener('click', closeDrawer);
drawer.addEventListener('click', event => { if (event.target === drawer) closeDrawer(); });
drawer.addEventListener('close', () => $('mobile-open').setAttribute('aria-expanded', 'false'));
mobile.addEventListener('change', settleLayout);
window.addEventListener('resize', fitViewport);
viewport?.addEventListener('resize', fitViewport);
viewport?.addEventListener('scroll', fitViewport);
document.addEventListener('focusin', fitViewport);
document.addEventListener('focusout', fitViewport);

$('new').addEventListener('click', () => {
  closeDrawer(); choose(null, state.filter || state.details?.project);
});
$('reload').addEventListener('click', async () => {
  await refresh();
  await loadHistory(false, { followUp: true });
  connectFeed();
  void refreshModels(true);
});
$('more-threads').addEventListener('click', () => refreshList(true));
$('older').addEventListener('click', () => loadHistory(true));
$('history').addEventListener('scroll', syncLatestButton, { passive: true });
$('latest').addEventListener('click', () => {
  const panel = $('history');
  panel.focus({ preventScroll: true });
  panel.scrollTop = panel.scrollHeight;
  syncLatestButton();
});
$('projects').addEventListener('change', event => {
  state.filter = event.target.value;
  choose(null, state.filter);
  void refreshList();
});
$('archive').addEventListener('change', event => {
  state.archived = event.target.value === 'archived';
  menus();
  void refreshList();
});
let searchTimer;
$('search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void refreshList(), 240);
});
$('start-project').addEventListener('change', event => {
  saveDraft(); assignStart(event.target.value); restoreDraft(); menus(); controls(); void refreshModels();
});
$('start-root').addEventListener('change', event => {
  saveDraft(); state.root = event.target.value; restoreDraft(); controls(); void refreshModels();
});
$('model').addEventListener('change', event => { state.modelWanted = event.target.value; });
$('prompt').addEventListener('input', controls);
$('codex-tab').addEventListener('click', () => switchTab('codex'));
$('chat-tab').addEventListener('click', () => switchTab('chat'));

async function sendMessage(fork = false) {
  if ($('send').disabled || (fork && state.fork !== state.id)) return;
  const text = $('prompt').value.trim();
  if (!text) return;
  note('正在交给本机 Codex…');
  state.pending = true; controls();
  try {
    const body = state.id ? { text, fork, restore: Boolean(state.details?.archived) }
      : { text, project: state.start, root: state.root };
    if (state.modelKey === draftKey() && state.modelWanted) body.model = state.modelWanted;
    const result = await api(state.id ? threadPath() + '/messages' : 'threads', body);
    $('prompt').value = '';
    if (state.archived) { state.archived = false; $('archive').value = 'active'; }
    if (!state.id && state.filter && state.filter !== state.start) state.filter = state.start;
    state.modelWanted = '';
    choose(result.id);
    await refresh();
    if (result.forked) note('已在副本中发送。');
  } catch (error) {
    if (error.code === 'thread_busy' && state.id) {
      state.fork = state.id;
      void loadHistory(false, { quiet: true, followUp: true });
    }
    if (error.code === 'model_unavailable') void refreshModels(true);
    note(error.message);
  } finally { state.pending = false; controls(); }
}
$('composer').addEventListener('submit', event => { event.preventDefault(); void sendMessage(); });
// Keep the composer in place between pressing Send and submitting while the keyboard is open.
$('send').addEventListener('pointerdown', event => {
  if (document.body.classList.contains('keyboard-open') && document.activeElement === $('prompt')) event.preventDefault();
});
$('fork').addEventListener('click', () => { void sendMessage(true); });
$('stop').addEventListener('click', async () => {
  if (!state.id || !state.running) return;
  $('stop').disabled = true;
  try { await api(threadPath() + '/stop', {}); await loadHistory(false, { followUp: true }); }
  catch (error) { note(error.message); }
  finally { $('stop').disabled = false; }
});
$('private-form').addEventListener('submit', event => {
  event.preventDefault();
  try {
    const url = new URL($('private-url').value);
    const chat = /^\/c\/[a-f0-9-]{36}\/?$/i;
    const project = /^\/g\/g-p-[a-z0-9-]{10,160}(?:\/project|\/c\/[a-f0-9-]{36})?\/?$/i;
    if (url.origin !== 'https://chatgpt.com' || url.username || url.password ||
      !(chat.test(url.pathname) || project.test(url.pathname))) throw new Error();
    show($('private-error'), false);
    window.open('https://chatgpt.com' + url.pathname, '_blank', 'noopener,noreferrer');
  } catch {
    $('private-error').textContent = '请输入 chatgpt.com 的私有项目或聊天地址。';
    show($('private-error'), true);
  }
});
async function tick() {
  try {
    if (!document.hidden && state.tab === 'codex' && !state.pending) {
      if (!state.ready) await refresh();
      if (state.id) {
        if (!feed?.open || Date.now() - lastHistoryAt >= 6500) {
          void loadHistory(false, { quiet: Boolean(state.details) });
        }
        connectFeed();
      }
    }
  } finally { setTimeout(tick, state.running ? 1100 : state.desktopRunning ? 2000 : 6500); }
}
function resumeSync() {
  if (document.hidden || state.tab !== 'codex') return;
  void loadHistory(false, { quiet: true, followUp: true });
  connectFeed();
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopFeed();
  else resumeSync();
});
window.addEventListener('online', resumeSync);
window.addEventListener('pageshow', event => { if (event.persisted) resumeSync(); });
settleLayout();
render();
void tick();

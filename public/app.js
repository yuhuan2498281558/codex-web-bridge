'use strict';
const $ = id => document.getElementById(id);
const phone = window.handset;
const viewId = document.querySelector('meta[name="bridge-view"]')?.content;
const bridgeHeaders = () => ({ 'X-Chat-Bridge': '1', ...(viewId && { 'X-Bridge-View': viewId }) });
const identities = viewId && typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('codex-key-session') : null;
if (identities) identities.onmessage = () => { stopFeed(); location.replace(location.pathname); };
const make = (tag, text, css) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (css) node.className = css;
  return node;
};
const icon = name => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '#i-' + name);
  svg.classList.add('ico');
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
};
function actionButton(label, glyph, css, action) {
  const button = make('button', undefined, css);
  button.type = 'button';
  button.append(icon(glyph), make('span', label));
  button.addEventListener('click', action);
  return button;
}
const option = (value, text) => Object.assign(make('option', text), { value });
const show = (node, visible) => { if (node.hidden !== !visible) node.hidden = !visible; };
const titleOf = thread => thread ? (thread.isFork ? '续写副本 · ' : '') + thread.title : '新聊天';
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
  busyRejected: false, waiting: null, archived: false, filter: '', start: '', root: '', total: 0, details: null,
  draft: new Map(), catalogLoaded: false, models: [], modelBaseline: '', modelWanted: '',
  modelKey: '', modelRequest: 0, modelError: false, effortBaseline: '', effortWanted: '', beforePersistent: '',
  platform: '本机', paired: false, keyMode: Boolean(viewId), demo: false, account: '', provider: '', runningThread: null, requests: new Map() };
const turnViews = new Map();
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
function animate(element, frames, duration = 190) {
  if (!reducedMotion.matches && element.animate) {
    return element.animate(frames, { duration, easing: 'cubic-bezier(.2,.8,.2,1)' });
  }
}
let feed, feedRetryAt = 0, historyLoad, olderLoad, lastHistoryAt = 0, lastStatusAt = 0;

async function api(path, data, signal) {
  if (phone) return phone.api(path, data, signal);
  const headers = bridgeHeaders();
  const options = { headers, credentials: 'same-origin', cache: 'no-store', signal };
  if (data !== undefined) {
    options.method = 'POST';
    options.body = JSON.stringify(data);
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(new URL('api/' + path, document.baseURI), options).catch(error => {
    if (error.name === 'AbortError') throw error;
    throw new Error('无法连接本机，请检查网络。连接恢复后可重试。');
  });
  const result = await response.json().catch(() => { throw new Error('未收到可识别的回复，请检查桥接连接后重试。'); });
  if (response.status === 401 && result.code === 'pair_required') {
    stopFeed();
    location.reload();
  }
  if (!response.ok) throw Object.assign(new Error(result.error || '暂时无法连接，请稍后再试。'),
    { code: result.code, status: response.status });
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
const root = () => state.keyMode ? { ready: true, write: false } :
  group(state.start)?.roots.find(folder => folder.id === state.root);
const draftKey = () => state.id ? 't:' + state.id : 'new:' + state.start + ':' + state.root;
const saveDraft = () => { state.draft.set(draftKey(), $('prompt').value); };
const restoreDraft = () => {
  $('prompt').value = state.draft.get(draftKey()) || '';
  fitPrompt();
};
function note(value, code = '') {
  $('notice').textContent = value || '';
  $('notice').dataset.code = code;
  show($('notice'), Boolean(value));
}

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
    note('正在从本机下载文件…');
    try {
      const response = await fetch(new URL('api/' + threadPath(thread) + '/download', document.baseURI), {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { ...bridgeHeaders(), 'Content-Type': 'application/json' },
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

function appendMarkdown(parent, tokens, thread, outputs) {
  // Render only known Markdown nodes. Conversation text never becomes raw HTML.
  const stack = [parent];
  for (const token of tokens) {
    if (token.hidden) continue;
    const container = stack.at(-1);
    if (token.type === 'inline') appendMarkdown(container, token.children || [], thread, outputs);
    else if (token.type === 'text') container.append(token.content);
    else if (token.type === 'softbreak') container.append(' ');
    else if (token.type === 'code_inline') {
      const ref=outputs?.find(file=>file.href===token.content);
      container.append(ref ? phone.outputLink(ref,token.content) : make('code',token.content));
    }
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
      const ref=outputs?.find(file=>file.href===token.attrGet('src'));
      if (ref) {container.append(phone.outputLink(ref,token.content || ref.name,true)); continue;}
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
        const ref=outputs?.find(file=>file.href===href);
        if (ref) node=phone.outputLink(ref);
        else if (/^https?:\/\//i.test(href)) {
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
  if (phone && message.role === 'user') return phone.userBubble(message.text,message.files);
  if (message.role !== 'assistant' || !markdown) return make('div', message.text, 'text');
  const node = make('div', undefined, 'text markdown');
  appendMarkdown(node, markdown.parse(message.text, {}), thread, phone && message.outputs);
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
      if (after.text === before.text && after.outputs && !before.outputs) return after;
      if (after.text === before.text && after.commentary && !before.commentary) return after;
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
  if (previous?.status === 'inProgress' && terminal(latest)) {
    void refreshList();
  }
  if (reconcile) void loadHistory(false, { quiet: true, followUp: true });
}

function applyDelta(frame) {
  const turn = state.current.at(-1);
  if (terminal(turn) && turn.id === frame.turnId) return;
  const item = turn?.messages.find(value => value.id === frame.itemId);
  // History polling can race ahead of a live stream. Never append twice or
  // skip text. Reconnect for a fresh snapshot if the common prefix is lost.
  if (!turn || turn.id !== frame.turnId || item?.role !== 'assistant' ||
      !Number.isSafeInteger(frame.offset) || frame.offset < 0 || frame.offset > item.text.length ||
      typeof frame.text !== 'string') throw new Error('Snapshot required');
  const overlap = Math.min(item.text.length - frame.offset, frame.text.length);
  if (!item.text.startsWith(frame.text.slice(0, overlap), frame.offset)) throw new Error('Snapshot required');
  if (overlap === frame.text.length) return;
  state.current[state.current.length - 1] = { ...turn, messages: turn.messages.map(message =>
    message === item ? { ...item, text: item.text + frame.text.slice(overlap) } : message) };
  state.liveRevision++;
  // Multiple network chunks can arrive in one paint.
  if (!deltaFrame) deltaFrame = requestAnimationFrame(() => { deltaFrame = 0; render(true); });
}

function setDesktopStatus(frame) {
  if (frame.running) state.runningThread = state.id;
  else if (state.id === state.runningThread) state.runningThread = null;
  const wasBusy = desktopBusy();
  state.desktopAttached = frame.desktopAttached ?? state.desktopAttached;
  state.desktopRunning = Boolean(frame.desktopRunning);
  if (state.waiting && state.running) {
    state.waiting = null;
    note('原对话已有网页任务，已取消等待。草稿未发送。');
  }
  if (frame.desktopAttached === false && frame.desktopRunning === false && frame.running === false && !state.pending) {
    if (wasBusy) state.busyRejected = false;
    if (state.waiting && !frame.thread) {
      // Compact live snapshots have no workspace or permission metadata.
      void loadHistory(false, { quiet: true, followUp: true });
    } else if (state.waiting) {
      // Let history finish updating workspace and model before committing.
      const intent = state.waiting;
      queueMicrotask(() => sendWhenReleased(intent));
    } else if (wasBusy && $('prompt').value.trim() && $('notice').hidden) {
      note('原对话已释放，按 Enter 发送草稿。', 'released');
    }
  }
  if (desktopBusy() && $('notice').dataset.code === 'released') note();
}
const desktopBusy = () => state.desktopAttached || state.desktopRunning;
const canFork = () => !phone && !state.keyMode && state.id && !state.running &&
  (desktopBusy() || state.busyRejected || state.waiting);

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
      const response = phone ? await phone.signed(threadPath() + '/live', undefined, connection.controller.signal) :
        await fetch(url, { headers: { ...bridgeHeaders(), 'X-Bridge-Stream': 'delta-v1' }, cache: 'no-store',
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
          if (frame.type === 'delta') { applyDelta(frame); continue; }
          if (frame.type !== 'snapshot') continue;
          const first = !connection.open;
          connection.open = true;
          applyProgress(frame, first);
        }
        if (buffer.length > 6000000) throw new Error('Live update too large');
      }
    } catch {
      // Ordinary history polling resumes if the live connection drops.
      if (stillHere()) void loadHistory(false, { quiet: true, followUp: true });
    } finally {
      connection.controller.abort();
      if (stillHere()) {
        feed = undefined;
        feedRetryAt = Date.now() + 3800;
      }
    }
  })();
}

const baselineModel = () => (state.id ? state.details?.model : null) || state.modelBaseline;
const availableModel = () => state.modelKey === draftKey() &&
  state.models.some(model => model.id === (state.modelWanted || baselineModel()));
const selectedModel = () => state.models.find(entry => entry.id === (state.modelWanted || baselineModel()));
const effortLabels = new Map(Object.entries({
  none: ['关闭', '不使用额外推理'],
  minimal: ['极低', '尽量减少推理时间'],
  low: ['低', '轻量推理，快速回答'],
  medium: ['中', '平衡速度和推理深度，适合日常任务'],
  high: ['高', '深入推理，适合复杂问题'],
  xhigh: ['极高', '对复杂问题进行更深入的推理'],
  max: ['最高', '以最高推理强度处理最难的问题'],
  ultra: ['Ultra', '以最高强度推理并自动委派任务'],
  persistent: ['Persistent', '持续处理耗时较长的任务'],
}));
function modelName(name) {
  return state.keyMode ? name : name.replace(/^GPT-(\d+\.\d+)-(Astra|Sol|Luna)$/i, '$1 $2');
}
const sliderLevels = model => model.efforts.filter(level => level !== 'persistent');
function currentEffort(model) {
  const values = model?.efforts;
  if (state.keyMode || !values?.length) return '';
  return [state.effortWanted, state.effortBaseline, model.defaultEffort].find(value => values.includes(value)) || '';
}
function supportsSlider() {
  const model = selectedModel();
  return Boolean(currentEffort(model) && model.efforts.length > 1);
}

function updateModelLabel() {
  const model = selectedModel();
  const name = modelName(model?.label || state.modelWanted || baselineModel() || '');
  const unavailable = state.keyMode && state.models.length && !availableModel();
  const effort = supportsSlider() ? currentEffort(model) : '';
  const [mode, description] = effortLabels.get(effort) || [effort, ''];
  const hint = state.modelError ? '模型列表暂不可用，请刷新' :
    !state.models.length ? '正在读取模型…' : unavailable ? '此模型不可用，请重新选择' : '所选模型从下一条消息生效';
  const button = $('model');
  $('model-name').textContent = unavailable ? '选择模型' : name || (state.modelError ? '暂不可用' : '选择模型');
  $('model-mode').textContent = mode;
  show($('model-mode'), Boolean(mode));
  button.parentElement.dataset.effort = effort;
  $('model-hint').textContent = hint;
  const summary = [name, mode].filter(Boolean).join(' ');
  button.title = [summary, description, hint].filter(Boolean).join(' · ');
  button.setAttribute('aria-label', '选择模型' + (summary ? '，' + summary : ''));
  const slider = $('effort'), infinity = $('effort-infinity');
  const persistent = effort === 'persistent';
  show(infinity, Boolean(effort && model.efforts.includes('persistent')));
  infinity.setAttribute('aria-pressed', String(persistent));
  show($('effort-warning'), persistent || effort === 'ultra');
  slider.disabled = !effort;
  if (!effort) return;
  $('model-label').textContent = name;
  $('effort-label').textContent = mode;
  $('model-current').setAttribute('aria-label', summary + '，切换模型');
  $('model-current').title = description + ' · 点击切换模型';
  // The infinity button is separate. While selected, the range extends to
  // its center so that dragging back or pressing ArrowLeft exits Persistent.
  const levels = sliderLevels(model);
  const index = persistent ? levels.length : levels.indexOf(effort);
  slider.max = persistent ? levels.length : levels.length - 1;
  slider.value = index;
  slider.setAttribute('aria-valuetext', [mode, description].filter(Boolean).join('，'));
  slider.title = slider.getAttribute('aria-valuetext');
  const dots = $('effort-dots');
  if (dots.childElementCount !== levels.length) dots.replaceChildren(...levels.map(() => make('i')));
  Array.from(dots.children).forEach((dot, i) => dot.classList.toggle('filled', i <= index));
  $('effort-panel').style.setProperty('--amount', index / (Number(slider.max) || 1));
}

function modelPanel(list, focus = false) {
  const hasSlider = supportsSlider();
  const showList = list || !hasSlider;
  show($('effort-panel'), !showList);
  show($('model-choices'), showList);
  show($('model-back'), hasSlider);
  $('model-current').setAttribute('aria-expanded', String(showList && hasSlider));
  const popup = $('model-options');
  popup.classList.toggle('compact', !showList);
  if (popup.hidden) return;
  fitMenu();
  const selected = showList ? $('model-list').querySelector('[aria-pressed="true"]:not(:disabled)') ||
    $('model-list').querySelector('button:not(:disabled)') : $('model-current');
  popup.scrollTop = 0;
  if (showList && selected) {
    const offset = selected.getBoundingClientRect().top - popup.getBoundingClientRect().top;
    popup.scrollTop = Math.max(0, offset + selected.offsetHeight - popup.clientHeight + 10);
  }
  if (focus) selected?.focus({ preventScroll: true });
}
$('model-current').addEventListener('click', () => modelPanel(true, true));
$('model-back').addEventListener('click', () => modelPanel(false, true));
function selectEffort(level) {
  const model = selectedModel();
  if ($('model').disabled || !supportsSlider() || !model.efforts.includes(level)) return;
  const previous = currentEffort(model);
  if (level === 'persistent' && previous !== level) state.beforePersistent = previous;
  state.effortWanted = level;
  updateModelLabel();
  if (level !== previous) {
    animate($('effort-label'), [{ opacity: .55, translate: '0 2px' }, { opacity: 1, translate: '0 0' }], 150);
  }
  fitMenu();
}
$('effort-reset').addEventListener('click', () => {
  if (!supportsSlider()) return;
  const model = selectedModel();
  selectEffort([model.defaultEffort, state.effortBaseline].find(level => model.efforts.includes(level)) || sliderLevels(model)[0]);
});
$('effort-infinity').addEventListener('click', () => {
  const model = selectedModel();
  if (!supportsSlider() || !model.efforts.includes('persistent')) return;
  const levels = sliderLevels(model);
  const restore = [state.beforePersistent, state.effortBaseline, model.defaultEffort].find(level => levels.includes(level));
  selectEffort(currentEffort(model) === 'persistent' ? restore || levels[0] : 'persistent');
});
$('effort').addEventListener('input', event => {
  if (supportsSlider()) selectEffort(sliderLevels(selectedModel())[Number(event.target.value)]);
});
$('effort').addEventListener('keydown', event => {
  if (event.key === 'Enter') { event.preventDefault(); closeMenu(true); }
});

function modelMenu() {
  const baseline = baselineModel();
  updateModelLabel();
  const label = state.id ? '沿用当前模型' : state.keyMode ? '默认模型' : '项目默认模型';
  const current = state.models.find(model => model.id === baseline);
  const rows = [{ id: '', label: current?.label || baseline || label },
    ...state.models.filter(entry => entry.id !== baseline)];
  const buttons = rows.map(({ id, label: name }) => {
    const button = make('button');
    button.type = 'button';
    button.disabled = !id && state.keyMode && !current;
    button.setAttribute('aria-pressed', String(id === state.modelWanted));
    const text = make('span', modelName(name || id));
    if (!id && name !== label) text.append(make('small', label));
    button.append(text, icon('check'));
    button.addEventListener('click', () => {
      if ($('model').disabled) return;
      if (id !== state.modelWanted) state.effortWanted = state.beforePersistent = '';
      state.modelWanted = id;
      if (availableModel() && $('notice').dataset.code === 'model_unavailable') note();
      modelMenu(); controls();
      if (supportsSlider()) modelPanel(false, true);
      else closeMenu(true);
      fitPrompt();
    });
    return button;
  });
  $('model-list').replaceChildren(...buttons);
  modelPanel(false);
}

async function refreshModels(force = false) {
  if (phone && !state.id && !phone.isNew()) return;
  if (!state.ready || (!state.id && !root()?.ready)) return;
  const key = draftKey();
  if (key === state.modelKey && !force) return;
  if (key !== state.modelKey) {
    state.models = []; state.modelBaseline = ''; state.modelWanted = ''; state.modelError = false;
    state.effortBaseline = state.effortWanted = state.beforePersistent = '';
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
    state.effortBaseline = catalog.effort || '';
    if (state.modelWanted && !state.models.some(model => model.id === state.modelWanted)) {
      state.modelWanted = state.effortWanted = state.beforePersistent = '';
    }
    if (!selectedModel()?.efforts?.includes(state.effortWanted)) state.effortWanted = '';
    state.modelError = false;
  } catch {
    if (request !== state.modelRequest || key !== draftKey()) return;
    state.modelError = true;
    state.models = [];
    state.modelWanted = '';
  }
  modelMenu(); controls(); fitPrompt();
}

function draftControls() {
  if (phone) return phone.draft();
  const target = state.id ? state.details : root();
  const entered = Boolean($('prompt').value.trim());
  const disabled = !state.ready || state.pending || !target?.ready || state.running || !entered ||
    (state.keyMode && !availableModel());
  const waiting = Boolean(state.waiting);
  $('send').disabled = disabled || waiting;
  const choice = $('fork-choice');
  show(choice, Boolean(canFork() && target?.ready && entered));
  if (choice.hidden) return;
  choice.classList.toggle('waiting', waiting);
  const glyph = choice.querySelector('use');
  const iconId = waiting ? '#i-clock' : '#i-monitor';
  if (glyph.getAttribute('href') !== iconId) glyph.setAttribute('href', iconId);
  show($('wait-original'), !waiting);
  show($('cancel-wait'), waiting);
  $('wait-original').disabled = disabled || waiting;
  // The server resolves the exact fork boundary, including older pages.
  const hasContext = Boolean(state.cursor || state.current.some(turn => turn.status === 'completed'));
  $('fork').disabled = disabled || !hasContext;
  const hint = waiting ? '等待桌面释放后发送到原对话' :
    state.busyRejected ? '原对话被占用，消息未发送' :
    state.desktopRunning ? '桌面正在处理这条对话' : '桌面正在使用原对话';
  const detail = waiting ? '请保持本页打开。切换聊天或改发副本会取消等待。' :
    !hasContext ? '还没有已完成的回复，暂时无法创建副本。' :
    '副本从最近已完成的一轮继续，不会写回原对话。';
  if ($('fork-hint').textContent !== hint) $('fork-hint').textContent = hint;
  if ($('fork-detail').textContent !== detail) $('fork-detail').textContent = detail;
}

function controls() {
  const target = state.id ? state.details : root();
  const canSend = state.ready && !state.pending && target?.ready;
  if (state.waiting && !canSend) {
    state.waiting = null;
    note('对话暂不可用，已取消等待。草稿未发送。');
  }
  draftControls();
  // A read-only pending input keeps the caret and mobile keyboard in place.
  $('prompt').disabled = !state.ready || !target?.ready;
  $('prompt').readOnly = state.pending || Boolean(state.waiting);
  $('composer').classList.toggle('is-pending', state.pending);
  $('composer').setAttribute('aria-busy', String(state.pending));
  $('new').disabled = state.pending || !state.ready;
  if ($('chat-tab')) $('chat-tab').disabled = state.pending;
  show($('back-to-run'), Boolean(state.runningThread && state.id !== state.runningThread));
  $('back-to-run').disabled = state.pending;
  $('quick-new').disabled = $('new').disabled;
  $('find').disabled = state.pending || !state.ready;
  $('projects').disabled = $('find').disabled;
  $('archive').disabled = state.pending;
  $('clear-filter').disabled = state.pending;
  $('start-project').disabled = $('find').disabled;
  $('start-root').disabled = state.pending;
  $('tools').disabled = !canSend || Boolean(state.waiting);
  $('project-rows').inert = state.pending;
  $('model').disabled = !canSend || Boolean(state.waiting) || !state.models.length || state.modelKey !== draftKey();
  $('older').disabled = state.pending;
  show($('target'), !state.id && !state.keyMode);
  show($('manage'), state.keyMode && Boolean(state.details));
  $('manage').disabled = state.pending;
  show($('stop'), state.running);
  $('run').textContent = state.desktopRunning ? '桌面处理中' : state.running ? '正在运行' : '桌面占用中';
  $('run').classList.toggle('active', state.desktopRunning || state.running);
  show($('run'), state.running || state.desktopRunning || state.desktopAttached);
  $('composer').classList.toggle('is-running', state.running);
  const sendLabel = state.waiting ? '等待原对话释放' : state.details?.archived ? '恢复归档并发送' : '发送';
  $('send').setAttribute('aria-label', sendLabel);
  $('send').title = sendLabel + ' (Enter)';
  show($('restore-label'), Boolean(state.details?.archived));
  const path = state.id ? state.details?.workspace : target?.label;
  const permission = state.keyMode ? (state.demo ? '本机演示' : '独立会话')
    : !target?.ready ? '仅查看' : target.write ? '项目可写' : '文件只读';
  const scope = $('permission');
  show(scope, Boolean(state.ready && target));
  if (scope.querySelector('span').textContent !== permission) {
    scope.querySelector('span').textContent = permission;
    scope.querySelector('use').setAttribute('href', '#i-' + (state.keyMode ? 'key' : target?.write ? 'pen' : 'lock'));
  }
  scope.classList.toggle('write', Boolean(target?.write));
  scope.title = [permission, path].filter(Boolean).join(' · ');
  $('scope-heading').textContent = state.keyMode ? state.provider : [state.platform, permission].join(' · ');
  $('scope').textContent = state.keyMode ? (state.demo ? '本机模拟回复，不消耗额度。' : '生成回复将使用当前 Key 的额度。')
    : path || '未选择项目目录';
  $('scope-info').textContent = state.keyMode ? '仅文字对话，无法读取本机文件或桌面聊天。' :
    !target?.ready ? '原目录不可用，仅能查看历史消息。' : (target.write ? '允许修改这个项目的文件。' : '可以继续聊天，不能修改项目文件。') +
    '发送消息会使用本机 Codex 账号的额度。';
  $('disclaimer').textContent = state.keyMode ? (state.demo ? '本机模拟回复，不消耗额度。' : '仅文字对话，使用当前 Key 的额度。请核查重要信息。') :
    '使用本机 Codex 账号额度，重要内容请核实。';
  const chatContext = $('chat-context');
  show(chatContext, Boolean(state.id && path && !state.keyMode));
  chatContext.textContent = state.details?.projectName || path || '';
  chatContext.title = path || '';
  for (const button of document.querySelectorAll('.suggestion')) button.disabled = !canSend;
  phone?.controls();
  if (activeMenu?.disabled) closeMenu();
}

function sidebarProjectLimit() {
  // Reserve space for recent chats even on a short display.
  const row = mobile.matches ? 44 : 36;
  const other = mobile.matches ? 525 : 475;
  return Math.max(2, Math.min(5, Math.floor((innerHeight - other) / row)));
}
let lastProjectLimit;
function projectRows() {
  show($('project-section'), !state.keyMode && state.projects.length > 0);
  if (state.keyMode) return;
  const registered = state.projects.filter(project => project.kind === 'project');
  const pinned = group(state.filter || (state.id ? state.details?.project : state.start));
  const limit = lastProjectLimit = sidebarProjectLimit();
  const items = (registered.length ? registered : state.projects).slice(0, limit);
  if (pinned && !items.includes(pinned)) {
    items.unshift(pinned);
    if (items.length > limit) items.pop();
  }
  $('project-rows').replaceChildren(...items.map(project => {
    const active = state.filter === project.id;
    const item = actionButton(project.name, active ? 'folderOpen' : 'folder', 'side-item', () => {
      if (!state.pending) filterProject(project.id);
    });
    item.title = project.roots.map(folder => folder.label).join('\n') || project.name;
    item.setAttribute('aria-current', String(active && !state.id && state.tab === 'codex'));
    return item;
  }));
  show($('projects'), items.length < state.projects.length);
  show($('clear-filter'), Boolean(state.filter));
  $('clear-filter').title = '取消筛选 · ' + (group(state.filter)?.name || '');
}

function menus() {
  projectRows();
  const project = group(state.start);
  $('start-project').querySelector('span').textContent = project?.name || '选择项目';
  $('start-project').title = [project?.name, root()?.label].filter(Boolean).join(' · ');
  $('start-project').setAttribute('aria-label', '选择项目，当前为' + (project?.name || '未选择'));
  const folders = project?.roots || [];
  $('start-root').replaceChildren(...folders.map(folder => {
    const item = option(folder.id, folder.label + (folder.ready ? folder.write || folder.canCreateWritable ? '' : '（只读）' : '（不可用）'));
    item.disabled = !folder.ready;
    return item;
  }));
  $('start-root').value = state.root;
  $('start-root').title = root()?.label || '';
  show($('start-root'), folders.length > 1);
  for (const button of $('archive-menu').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String((button.dataset.archived === 'true') === state.archived));
  }
}

function recentTime(seconds) {
  if (!seconds) return '';
  const date = new Date(seconds * 1000), today = new Date();
  if (date.toDateString() === today.toDateString()) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return date.toLocaleDateString('zh-CN', { ...(date.getFullYear() !== today.getFullYear() && { year: 'numeric' }),
    month: 'numeric', day: 'numeric' });
}
function threadButton(thread, detailed = false) {
  const title = titleOf(thread);
  const button = make('button', undefined, 'thread' + (detailed ? ' result' : ''));
  button.type = 'button';
  const running = state.runningThread === thread.id;
  const info = [state.keyMode ? thread.model : thread.projectName || thread.workspace, running ? '运行中' : recentTime(thread.updatedAt)].filter(Boolean);
  button.title = [title, ...info].join('\n');
  if (detailed) button.append(icon('chat'));
  const label = make('span', undefined, 'thread-label');
  label.append(make('span', title, 'thread-title'));
  if (detailed) label.append(make('small', info.join(' · '), 'thread-meta'));
  button.append(label);
  if (running) button.append(make('span', '运行中', 'running-indicator'));
  button.setAttribute('aria-current', String(thread.id === state.id && state.tab === 'codex'));
  button.addEventListener('click', () => {
    if (state.pending) return;
    if (picker.open) picker.close();
    closeDrawer();
    if (state.tab !== 'codex') switchTab('codex');
    const fromSearch = detailed && (state.filter !== searchProject || state.archived !== searchArchived);
    if (fromSearch) { state.filter = searchProject; state.archived = searchArchived; }
    choose(thread.id);
    if (fromSearch) void refreshList();
  });
  return button;
}

function projectHome() {
  const project = !state.keyMode && !state.id && state.filter && state.filter === state.start && group(state.filter);
  $('codex').classList.toggle('project-home', Boolean(project));
  show($('project-home'), Boolean(project));
  const welcome = document.querySelector('.welcome');
  welcome.querySelector('span').textContent = project?.name || '我们先从哪里开始呢？';
  $('new').setAttribute('aria-current', String(!state.id && !project && state.tab === 'codex'));
  welcome.querySelector('svg').toggleAttribute('hidden', !project);
  if (!phone) $('prompt').placeholder = !project ? '询问 Codex' : root()?.ready ? '在这个项目中新建聊天' : '原目录不可用，仅可查看历史';
  const list = $('project-chats');
  list.replaceChildren();
  phone?.home(project);
  if (!project) return;
  const loaded = state.listFor === project.id && state.listArchived === state.archived;
  const count = loaded ? ' · ' + state.total : '';
  $('project-recent').textContent = (state.archived ? '已归档' : '最近聊天') + count;
  const previewCount = phone ? 35 : 5;
  show($('project-more'), loaded && state.total > previewCount);
  if (!loaded || !state.threads.length) {
    list.append(make('p', !loaded ? '正在读取聊天…' : state.archived ? '暂无归档聊天' : '这个项目还没有聊天', 'no-results'));
    return;
  }
  for (const thread of state.threads.slice(0, previewCount)) {
    const button = threadButton(thread);
    button.prepend(icon('chat'));
    if (thread.id !== state.runningThread) button.append(make('time', recentTime(thread.updatedAt)));
    list.append(button);
  }
}

function listView() {
  const list = $('threads');
  const loading = state.listFor !== state.filter || state.listArchived !== state.archived;
  if (loading) list.replaceChildren(make('p', '正在读取聊天…', 'no-results'));
  else list.replaceChildren(...state.threads.filter(thread=>!phone?.isPinned(thread.id)).map(thread => threadButton(thread)));
  if (state.ready && !loading && !state.threads.length) {
    const hint = state.archived ? '暂无归档聊天' : state.filter ? '这个项目还没有聊天' : '还没有聊天记录';
    list.append(make('p', hint, 'no-results'));
  }
  const name = group(state.filter)?.name;
  $('count').textContent = name ? name + (state.archived ? ' · 归档' : ' · 聊天') : state.archived ? '已归档' : '最近聊天';
  $('archive').title = $('count').textContent + (loading ? '' : ' · ' + state.total + ' 条') + '，点击切换';
  $('archive').setAttribute('aria-label', $('archive').title);
  show($('more-threads'), !loading && Boolean(state.more));
  projectHome();
}
function updateStatus(status) {
  if (phone) { phone.controlled = status.controlled; phone.waitingThread = status.waitingThread; }
  if (state.account && state.account !== status.account) { location.reload(); return; }
  const changed = state.runningThread !== (status.runningThread || null);
  state.runningThread = status.runningThread || null;
  lastStatusAt = Date.now();
  if (changed) void refreshList();
  $('connection').textContent = state.keyMode ? 'Key · ' + state.account : state.platform + ' 已连接';
  $('connection').className = 'connection online';
  controls();
}

const nearLatest = panel => panel.scrollHeight - panel.scrollTop - panel.clientHeight < 100;
function syncLatestButton() {
  show($('latest'), Boolean(state.id && state.current.length && !nearLatest($('history'))));
}
let deltaFrame = 0;
function reconcile(parent, rows) {
  const desired = new Set(rows);
  for (const child of [...parent.children]) if (!desired.has(child)) child.remove();
  rows.forEach((row, index) => {
    if (parent.children[index] !== row) parent.insertBefore(row, parent.children[index] || null);
  });
}

// Only group projected tool statuses and explicitly marked progress updates.
// Never hide the last assistant reply or cross a user-message boundary.
function messageGroups(messages) {
  let hasReply = false;
  const folded = new Set();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message.text) continue;
    if (message.role === 'user') hasReply = false;
    else if (message.role === 'activity' || (message.commentary && hasReply)) folded.add(message);
    else if (message.role === 'assistant') hasReply = true;
  }
  const groups = [];
  for (const message of messages) {
    if (!message.text) continue;
    if (!folded.has(message)) { groups.push(message); continue; }
    if (!groups.at(-1)?.steps) groups.push({ id: message.id, steps: [] });
    groups.at(-1).steps.push(message);
  }
  return groups;
}
function stepSummary(steps) {
  let commands = 0, files = 0, failed = 0, active = 0, updates = 0;
  for (const step of steps) {
    if (step.role === 'assistant') updates++;
    else if (step.kind === 'file' || step.text.startsWith('文件变更')) files++;
    else commands++;
    if (step.running || step.text === '本机命令 · 运行中') active++;
    if (step.failed || /^本机命令 · 退出码 /.test(step.text)) failed++;
  }
  const text = phone && updates === steps.length && !active && !failed ? '查看过程' :
    [active && '执行中', commands && commands + ' 条命令', files && files + ' 次文件操作',
      updates && updates + ' 条进度', failed && failed + ' 条异常'].filter(Boolean).join(' · ');
  return { text, failed, active };
}
function workLog(view, steps, downloadThread) {
  if (!view) {
    const node = make('details', undefined, 'work-log');
    const toggle = make('summary');
    const label = make('span');
    const lines = make('div', undefined, 'work-lines');
    toggle.append(label, icon('right'));
    node.append(toggle, lines);
    view = { node, label, lines };
    node.addEventListener('toggle', () => { if (node.open) populateSteps(view); });
  }
  view.downloadThread = downloadThread;
  view.steps = steps;
  const summary = stepSummary(steps);
  if (view.label.textContent !== summary.text) view.label.textContent = summary.text;
  view.node.classList.toggle('has-error', Boolean(summary.failed));
  view.node.classList.toggle('in-progress', Boolean(summary.active));
  if (view.node.open) populateSteps(view);
  return view;
}
function populateSteps(view) {
  const signature = JSON.stringify(view.steps);
  if (signature === view.shown) return;
  view.shown = signature;
  const rows = [];
  for (let i = 0; i < view.steps.length; i++) {
    const step = view.steps[i];
    if (step.role === 'assistant') {
      rows.push(messageContent(step, view.downloadThread));
      continue;
    }
    let repeats = 1;
    while (view.steps[i + 1]?.role === 'activity' && view.steps[i + 1].text === step.text) { repeats++; i++; }
    const row = make('div', step.text, 'activity');
    if (repeats > 1) row.append(make('span', '× ' + repeats));
    if (step.failed) row.classList.add('failed');
    rows.push(row);
  }
  view.lines.replaceChildren(...rows);
}
function messageView(view, message, turn, downloadThread) {
  const copyable = message.role === 'assistant' && terminal(turn);
  if (!view) {
    const node = make('article', undefined, 'message ' + message.role);
    const role = message.role === 'user' ? '你' : 'Codex' + (turn.model ? ' · ' + turn.model : '');
    node.append(make('span', role, 'speaker sr'));
    view = { node };
  }
  if (view.text !== message.text || view.outputs !== message.outputs || view.files !== message.files) {
    const body = messageContent(message, downloadThread);
    if (view.body) view.body.replaceWith(body);
    else view.node.append(body);
    view.body = body;
    view.text = message.text;
    view.outputs = message.outputs;
    view.files = message.files;
  }
  if (copyable && !view.copy) {
    const copy = actionButton('复制回复', 'copy', 'copy-reply icon-button', async () => {
      try {
        await navigator.clipboard.writeText(view.text);
        copy.classList.remove('failed');
        copy.replaceChildren(icon('check'), make('span', '已复制'));
        copy.title = '已复制';
        clearTimeout(view.reset);
        view.reset = setTimeout(() => {
          copy.replaceChildren(icon('copy'), make('span', '复制回复'));
          copy.title = '复制回复';
        }, 1600);
      } catch {
        copy.classList.add('failed');
        copy.querySelector('span').textContent = '请选中后复制';
      }
    });
    copy.title = '复制回复';
    view.node.append(copy);
    view.copy = copy;
  }
  return view;
}
function renderTurn(turn, downloadThread) {
  const previous = turnViews.get(turn.id);
  const view = previous && previous.downloadThread === downloadThread ? previous :
    { node: make('div', undefined, 'turn'), entries: new Map(), downloadThread };
  if (view.turn === turn) return view.node;
  const entries = new Map(), rows = [];
  for (const message of messageGroups(turn.messages)) {
    const key = (message.steps ? 'log' : message.role) + ':' + message.id;
    const pending = message.role === 'user' && view.entries.get('user:pending-user');
    const prior = view.entries.get(key) || (pending?.text === message.text ? pending : null);
    const item = message.steps ? workLog(prior, message.steps, downloadThread) :
      messageView(prior, message, turn, downloadThread);
    entries.set(key, item);
    rows.push(item.node);
    if (!prior && !message.steps && !terminal(turn) && (state.running || state.desktopRunning)) {
      animate(item.node, [{ opacity: 0, translate: '0 4px' }, { opacity: 1, translate: '0 0' }], 180);
    }
  }
  if (turn.error || turn.status === 'interrupted' || turn.status === 'failed') {
    rows.push(make('p', turn.error || (turn.status === 'interrupted' ? '这一轮已停止。' : '这一轮未完成。'), 'notice'));
  } else if (turn.status === 'awaitingStatus') {
    rows.push(make('p', '尚未收到本机的结束状态。', 'notice'));
  }
  reconcile(view.node, rows);
  view.entries = entries;
  view.turn = turn;
  turnViews.set(turn.id, view);
  return view.node;
}
const working = make('p', undefined, 'working');
working.setAttribute('role', 'status');
function render(textOnly = false) {
  const turns = state.current;
  const downloadThread = state.details?.download ? state.id : null;
  const panel = $('history'), anchor = nearLatest(panel);
  if (!textOnly) controls();
  const rows = [];
  const displayed = new Set(turns.map(turn => turn.id));
  for (const key of turnViews.keys()) if (!displayed.has(key)) turnViews.delete(key);
  if (!turns.length && state.id) {
    rows.push(make('p', state.details ? '正在读取聊天记录…' : '正在连接…', 'empty'));
  }
  for (const turn of turns) rows.push(renderTurn(turn, downloadThread));
  if (state.running || state.desktopRunning) {
    const label = state.running ? '正在处理' : '正在同步桌面进度';
    if (working.textContent !== label) working.textContent = label;
    rows.push(working);
  }
  reconcile($('messages'), rows);
  if (anchor) panel.scrollTop = panel.scrollHeight;
  syncLatestButton();
}

async function refreshList(append = false) {
  const version = ++state.listGeneration;
  if (state.listFor !== state.filter || state.listArchived !== state.archived) listView();
  const url = 'threads' + query({ project: state.filter,
    archived: state.archived ? '1' : '', cursor: append ? state.more : '' });
  try {
    const page = await api(url);
    if (version !== state.listGeneration) return;
    const threads = append ? [...state.threads, ...page.threads] : page.threads;
    state.listFor = state.filter;
    state.listArchived = state.archived;
    state.threads = [...new Map(threads.map(item => [item.id, item])).values()];
    state.more = page.cursor;
    state.total = page.total;
    listView();
  } catch (error) {
    if (version !== state.listGeneration) return;
    if (state.listFor !== state.filter || state.listArchived !== state.archived) {
      $('threads').replaceChildren(make('p', '读取失败，请点击刷新。', 'no-results'));
      $('project-chats').replaceChildren(make('p', '读取失败，请点击刷新。', 'no-results'));
    }
    note(error.message);
  }
}

let refreshing;
function refresh() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const [status, catalog] = await Promise.all([api('status'), api('projects?refresh=1')]);
      state.platform = status.platform || '本机';
      state.paired = Boolean(status.paired);
      state.keyMode = Boolean(status.keyMode);
      state.demo = Boolean(status.demo);
      state.provider = status.provider;
      if (state.account && state.account !== status.account) { location.reload(); return; }
      state.account = status.account;
      document.body.classList.toggle('key-mode', state.keyMode);
      show($('identity'), state.keyMode);
      if (state.keyMode) {
        $('brand-text').textContent = state.provider;
        document.querySelector('.avatar').replaceChildren(icon('person'));
        $('node-name').textContent = state.provider;
        $('key-id').textContent = 'Key · ' + state.account;
        $('key-id').title = '站内会话标识，与 API Key 原文无关';
        $('mobile-close').setAttribute('aria-label', '关闭聊天列表');
      }
      show($('logout'), state.paired);
      state.runningThread = status.runningThread || null;
      updateStatus(status);
      $('connection').title = 'Codex ' + (status.version || 'CLI');
      $('workspace').textContent = state.keyMode ? '我的对话' : '项目和对话';
      state.ready = status.online;
      state.projects = catalog.projects;
      if (!state.catalogLoaded) buildSuggestions();
      if (!group(state.filter)) state.filter = '';
      if (!group(state.start)) state.start = catalog.defaultProject;
      if (!root()?.ready) {
        const folders = group(state.start)?.roots || [];
        state.root = (folders.find(folder => folder.id === catalog.defaultRoot && folder.ready)
          || folders.find(folder => folder.ready))?.id || '';
      }
      menus(); header(); render();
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
      if (phone && !state.pending) phone.sync(page);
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
    if (target === state.generation && state.keyMode && error.status === 404 && !older) {
      choose(null);
      note('这条对话不在当前 Key 的记录中，请从列表重新选择。');
      return;
    }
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
  const home = !state.id;
  $('codex').classList.toggle('home', home);
  show(document.querySelector('.history-pane'), !home);
  show(document.querySelector('.heading'), !home);
  $('title').textContent = state.id && !state.details ? '读取聊天…' : titleOf(state.details);
  const badges = [state.details?.projectName, state.details?.workspace, state.details?.archived ? '已归档' : null]
    .filter(Boolean);
  $('context').textContent = state.keyMode ? [state.provider, state.details?.archived ? '已归档' : state.details?.model || '新建会话'].join(' · ') :
    badges.length ? badges.join(' · ') : state.id ? '本机对话' :
    [group(state.start)?.name, root()?.label].filter(Boolean).join(' · ') || '在本机运行';
  $('context').title = $('context').textContent;
  $('title').title = $('title').textContent;
}

function assignStart(id) {
  const folders = group(id)?.roots || [];
  const first = folders.find(folder => folder.ready);
  state.start = id;
  state.root = first?.id || '';
}
function choose(id, selectProject, receipt) {
  const entry = document.querySelector('.entry-row');
  // The phone project browser has no composer. Its hidden rect is not a starting position.
  const moving = !phone && Boolean(id) !== Boolean(state.id) && !document.body.classList.contains('keyboard-open');
  const before = moving && entry.getBoundingClientRect().top;
  const sameThread = receipt && id === state.id;
  const previous = state.details;
  closeMenu();
  stopFeed();
  feedRetryAt = 0;
  lastHistoryAt = 0;
  historyLoad?.controller.abort();
  olderLoad?.controller.abort();
  historyLoad = olderLoad = undefined;
  saveDraft();
  state.id = id || null; state.generation++;
  state.details = (sameThread ? previous : state.threads.find(thread => thread.id === state.id)) || null;
  state.busyRejected = false;
  state.waiting = null;
  state.running = false; state.desktopRunning = false; state.desktopAttached = false;
  if (!sameThread) {
    state.cursor = null;
    state.current = []; turnViews.clear();
  }
  // Once the server acknowledges this exact turn, show its user message
  // immediately. Subsequent snapshots replace the temporary user item by ID.
  if (receipt?.turnId && !receipt.duplicate && !state.current.some(turn => turn.id === receipt.turnId)) {
    state.running = true;
    state.runningThread = id;
    state.current.push({ id: receipt.turnId, status: 'inProgress', model: receipt.model,
      messages: [{ id: 'pending-user', role: 'user', text: receipt.text, ...(phone && receipt.files?.length && {files:receipt.files}) }] });
    const start = root();
    state.details = { ...(state.details || { id, ready: true, title: receipt.text.slice(0, 70), isFork: receipt.forked,
      workspace: receipt.forked ? previous?.workspace : start?.label,
      projectName: receipt.forked ? previous?.projectName : group(state.start)?.name,
      write: receipt.forked ? previous?.write : start?.write }), model: receipt.model, archived: false };
  }
  if (!id && selectProject && selectProject !== state.start) assignStart(selectProject);
  restoreDraft();
  const next = id ? '#thread=' + id : location.pathname + location.search;
  if (id || location.hash) window.history.replaceState(null, '', next);
  header();
  modelMenu();
  show($('older'), Boolean(state.cursor));
  note();
  menus(); render(); listView();
  fitPrompt();
  if (receipt) $('history').scrollTop = $('history').scrollHeight;
  if (moving) {
    const distance = before - entry.getBoundingClientRect().top;
    if (Math.abs(distance) > 4) animate(entry, [{ transform: 'translateY(' + distance + 'px)' },
      { transform: 'translateY(0)' }], 300);
  }
  if (id && !sameThread) animate($('messages'), phone ? [{ opacity: 0 }, { opacity: 1 }] :
    [{ opacity: 0, translate: '0 5px' }, { opacity: 1, translate: '0 0' }]);
  void refreshModels(Boolean(receipt));
  if (id) void loadHistory()?.then(connectFeed);
}
function switchTab(tab) {
  if (state.keyMode) return;
  closeDrawer();
  if (tab !== 'codex' && state.waiting) cancelWait();
  state.tab = tab;
  if (tab !== 'codex') stopFeed();
  closeMenu();
  document.body.classList.toggle('chat-tab-active', tab === 'chat');
  show($('codex-tab'), tab === 'chat');
  show($('codex'), tab === 'codex'); show($('chat'), tab === 'chat');
  $('codex-tab').setAttribute('aria-pressed', String(tab === 'codex'));
  $('chat-tab').setAttribute('aria-pressed', String(tab === 'chat'));
  if (tab === 'codex') { fitPrompt(); void refresh(); resumeSync(); }
  listView();
}

const mobile = matchMedia('(max-width: 800px), (pointer: coarse) and (max-width: 1024px) and (max-height: 500px)');
const drawer = $('mobile-drawer');
const sidebar = $('sidebar');
const viewport = window.visualViewport;
let baselineHeight = 0, baselineWidth = 0, fitFrame = 0;

function closeDrawer() {
  closeMenu();
  if (drawer.open) drawer.close();
  $('mobile-open').setAttribute('aria-expanded', 'false');
}
function openDrawer() {
  if (!mobile.matches) {
    $('sidebar-slot').inert = false;
    document.body.classList.remove('side-hidden');
    $('collapse').focus();
    fitPrompt();
    return;
  }
  if (drawer.open) return;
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
    fitMenu();
  });
}
function settleLayout() {
  closeMenu();
  phone?.layout(mobile.matches);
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
  fitPrompt();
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

let activeMenu;
const menuFor = button => button.id === 'model' ? $('model-options') : $(button.getAttribute('aria-controls'));
function closeMenu(focus = false) {
  if (!activeMenu) return;
  const button = activeMenu;
  activeMenu = null;
  if (button.id === 'model' && $('model-sheet')?.open) $('model-sheet').close();
  show(menuFor(button), false);
  button.setAttribute('aria-expanded', 'false');
  if (button.id === 'model') fitPrompt();
  if (focus) button.focus({ preventScroll: true });
}
function fitMenu() {
  const button = activeMenu;
  if (!button || !['archive', 'tools', 'model'].includes(button.id)) return;
  const menu = menuFor(button);
  if (button.id === 'model' && phone && mobile.matches) {
    // The modal uses the visual viewport, independent of button/label width.
    menu.classList.remove('above');
    return;
  }
  const { top, bottom, right } = button.getBoundingClientRect();
  const clip = button.closest('.thread-scroll, .home')?.getBoundingClientRect();
  const y = viewport?.offsetTop || 0;
  const upper = Math.max(y, clip?.top ?? y);
  const lower = Math.min(y + (viewport?.height || innerHeight), clip?.bottom ?? Infinity);
  const spaceAbove = top - upper - 12, spaceBelow = lower - bottom - 12;
  // Allow for the quota notice so that the range stays put when entering Ultra.
  const attachmentMenu = phone && mobile.matches && button.id==='tools' && menu.querySelector('.attachment-actions:not([hidden])');
  const needed = Math.max(menu.scrollHeight + 2, attachmentMenu ? 256 : menu.classList.contains('compact') ? 152 : 0);
  const above = (button.id === 'model' && spaceAbove >= needed) || (spaceBelow < needed && spaceAbove > spaceBelow);
  menu.classList.toggle('above', above);
  let room = above ? spaceAbove : spaceBelow;
  if (button.id === 'model') {
    // Anchor above the entire composer when text wraps and there is room.
    const entry = button.closest('.entry-row').getBoundingClientRect();
    const offset = top - entry.top - 8;
    const gap = above && offset > 2 && spaceAbove - offset >= needed ? offset : 0;
    menu.style.setProperty('--lift', gap + 'px');
    room -= gap;
    const shift = Math.max(0, 10 + menu.offsetWidth - right);
    menu.style.setProperty('--shift', shift + 'px');
  }
  menu.style.setProperty('--menu-room', Math.max(50, room) + 'px');
}
for (const id of ['profile', 'tools', 'model', 'permission', 'archive']) {
  const button = $(id), menu = menuFor(button);
  button.addEventListener('click', event => {
    const toggleOff = activeMenu === button;
    closeMenu();
    if (toggleOff) return;
    activeMenu = button;
    show(menu, true);
    button.setAttribute('aria-expanded', 'true');
    if (id === 'model' && phone && mobile.matches) $('model-sheet').showModal();
    menu.scrollTop = 0;
    fitMenu();
    if (id === 'model') modelPanel(false, event.detail === 0);
    else if (event.detail === 0) [...menu.querySelectorAll('button:not(:disabled)')]
      .find(item=>!item.closest('[hidden]') && item.getClientRects().length)?.focus({ preventScroll: true });
  });
}
function dismissOutside(event) {
  if (activeMenu?.id === 'model' && $('model-sheet')?.contains(event.target)) return;
  if (activeMenu && !activeMenu.contains(event.target) && !menuFor(activeMenu).contains(event.target)) closeMenu();
}
document.addEventListener('pointerdown', dismissOutside);
document.addEventListener('focusin', dismissOutside);
document.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Escape' && activeMenu) {
    event.preventDefault(); closeMenu(true); return;
  }
  if (event.target === $('effort')) return;
  if (activeMenu && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
    const items = [...menuFor(activeMenu).querySelectorAll('button:not(:disabled)')]
      .filter(item => !item.closest('[hidden]') && item.getClientRects().length);
    if (!items.length) return;
    const at = items.indexOf(document.activeElement);
    const next = event.key === 'ArrowDown' ? at + 1 : (at < 0 ? 0 : at) - 1;
    event.preventDefault();
    items[(next + items.length) % items.length].focus();
  }
  if (picker.open || $('manage-dialog').open || !(event.ctrlKey || event.metaKey) || event.altKey) return;
  if (!event.shiftKey && event.key.toLowerCase() === 'k') {
    event.preventDefault(); openPicker('chat');
  } else if (event.shiftKey && event.key.toLowerCase() === 'o') {
    event.preventDefault(); startChat();
  }
});

function applyTheme(dark) {
  document.documentElement.classList.toggle('dark', dark);
  $('theme').querySelector('span').textContent = dark ? '切换到浅色模式' : '切换到深色模式';
  $('theme').querySelector('use').setAttribute('href', dark ? '#i-sun' : '#i-moon');
}
try { applyTheme(localStorage.getItem('codex-appearance') === 'dark'); } catch { applyTheme(false); }
$('theme').addEventListener('click', () => {
  const dark = !document.documentElement.classList.contains('dark');
  applyTheme(dark);
  try { localStorage.setItem('codex-appearance', dark ? 'dark' : 'light'); } catch {}
  closeMenu(true);
});

function buildSuggestions() {
  const prompts = state.keyMode ? [
    ['code', '解释代码', '请解释下面这段代码的执行流程和关键设计：'],
    ['branch', '排查报错', '请根据下面的报错分析可能的原因，并给出排查步骤：'],
    ['test', '编写测试', '请为下面这个函数编写测试，覆盖正常输入和边界情况：'],
  ] : [
    ['code', '了解项目', '请简要介绍当前项目的目录结构、主要功能和启动方式。'],
    ['branch', '检查改动', '请检查当前项目里尚未提交的改动，列出需要注意的地方，先不要修改文件。'],
    ['test', '梳理测试', '请说明这个项目有哪些测试、如何运行，还有哪些关键场景需要补充。'],
  ];
  const menu = $('tool-menu');
  menu.replaceChildren();
  if (!state.keyMode) menu.append(actionButton('切换项目', 'folder', 'switch-target', () => openPicker('target')));
  menu.append(actionButton('搜索聊天', 'search', '', () => openPicker('chat')), make('div', '常用提示', 'menu-title'));
  for (const [glyph, label, text] of prompts) {
    const insert = () => {
      closeMenu();
      const input = $('prompt');
      const fragment = (input.value.trim() ? '\n' : '') + text;
      if (input.value.length + fragment.length > input.maxLength) { note('内容过长，请先精简草稿。'); return; }
      input.value += fragment;
      input.focus(); fitPrompt(true); controls();
    };
    menu.append(actionButton(label, glyph, 'suggestion', insert));
  }
  phone?.buildAttachmentMenu(menu);
}
function fitPrompt(motion = false) {
  const input = $('prompt');
  if (!input.getClientRects().length) return;
  const panel = $('history'), pinned = nearLatest(panel);
  const entry = input.closest('.entry-row');
  if (phone && mobile.matches) {
    input.style.height='0px';
    const height=input.scrollHeight;
    input.style.height=height+'px';
    entry.classList.toggle('expanded',height>25);
    if (pinned && state.id) panel.scrollTop=panel.scrollHeight;
    return;
  }
  const from = motion && !reducedMotion.matches && entry.getBoundingClientRect();
  const expanded = entry.classList.contains('expanded');
  // Always measure wrapping at the single-row width. Using the expanded
  // width as the threshold causes a one/two-line oscillation near the edge.
  const explicit = input.value.includes('\n');
  entry.classList.toggle('expanded', explicit);
  input.style.height = '0px';
  if (!explicit && input.value && input.scrollHeight > input.clientHeight + 1) {
    entry.classList.add('expanded');
  }
  input.style.height = input.scrollHeight + 'px';
  if (pinned && state.id) panel.scrollTop = panel.scrollHeight;
  if (!from) return;
  const to = entry.getBoundingClientRect();
  if (from.height === to.height) return;
  // Move the border and the controls independently. Text and icons never
  // stretch, and neither the caret nor the scroll position waits on a timer.
  const dy = from.top - to.top;
  const bottom = from.bottom - to.bottom;
  animate(entry.querySelector('.entry-surface'), [
    { height: from.height + 'px', translate: '0 ' + dy + 'px' },
    { height: to.height + 'px', translate: '0 0' },
  ], 180);
  if (Math.abs(bottom) > 1) {
    for (const control of [$('tools'), $('model'), $(state.running ? 'stop' : 'send')]) {
      animate(control, [{ translate: '0 ' + bottom + 'px' }, { translate: '0 0' }], 180);
    }
  }
  const shift = expanded === entry.classList.contains('expanded') ? 0 : expanded ? -34 : 34;
  animate(input, [{ translate: shift + 'px ' + dy + 'px' }, { translate: '0 0' }], 165);
}
function startChat() {
  if (state.pending || !state.ready) return;
  if (phone) return phone.start();
  closeDrawer();
  if (state.tab !== 'codex') switchTab('codex');
  const selected = state.filter || state.details?.project;
  choose(null, selected === state.start ? null : selected);
  $('prompt').focus();
}
$('collapse').addEventListener('click', () => {
  closeMenu();
  document.body.classList.add('side-hidden');
  $('sidebar-slot').inert = true;
  $('mobile-open').focus();
  fitPrompt();
});
$('quick-new').addEventListener('click', startChat);
$('sidebar-slot').addEventListener('transitionend', event => {
  if (event.target === $('sidebar-slot') && event.propertyName === 'width') { fitPrompt(); fitMenu(); }
});
window.addEventListener('resize', () => {
  if (state.ready && !state.keyMode && lastProjectLimit !== sidebarProjectLimit()) projectRows();
  fitPrompt();
  fitMenu();
});
viewport?.addEventListener('resize', fitMenu);
document.querySelector('.entry-row').addEventListener('click', event => {
  if (event.target.matches('.entry-row')) $('prompt').focus();
});
$('new').addEventListener('click', startChat);
$('back-to-run').addEventListener('click', () => {
  if (state.runningThread && !state.pending) { closeDrawer(); if (state.tab !== 'codex') switchTab('codex'); choose(state.runningThread); }
});
$('logout').addEventListener('click', async () => {
  if (state.waiting) cancelWait();
  $('logout').disabled = true;
  try { await api('logout', {}); stopFeed(); identities?.postMessage('logout'); location.replace(location.pathname); }
  catch (error) { switchTab('codex'); note('未能退出，' + error.message); $('logout').disabled = false; }
});
$('manage').addEventListener('click', () => {
  if (state.pending || !state.details || !state.keyMode) return;
  $('edit-title').value = state.details.title;
  $('archive-action').textContent = state.details.archived ? '恢复对话' : '归档对话';
  $('archive-action').disabled = state.running;
  show($('edit-error'), false);
  $('manage-dialog').showModal();
  $('edit-title').select();
});
$('dismiss').addEventListener('click', () => $('manage-dialog').close());
async function manageThread(data) {
  const id = state.id;
  if (!id || state.pending || !state.keyMode || !state.details) return;
  $('save-title').disabled = $('archive-action').disabled = true;
  try {
    const updated = await api(threadPath(id) + '/edit', data);
    if (id !== state.id) return;
    $('manage-dialog').close();
    state.details = updated;
    if (data.archived !== undefined) {
      state.archived = updated.archived;
      menus();
    }
    header(); controls(); await refreshList();
  } catch (error) {
    $('edit-error').textContent = error.message; show($('edit-error'), true);
  } finally { $('save-title').disabled = false; $('archive-action').disabled = state.running; }
}
$('edit-form').addEventListener('submit', event => {
  event.preventDefault();
  void manageThread({ title: $('edit-title').value });
});
$('archive-action').addEventListener('click', () => void manageThread({ archived: !state.details.archived }));
$('reload').addEventListener('click', async () => {
  $('reload').disabled = true;
  try {
    await refresh();
    await loadHistory(false, { followUp: true });
    connectFeed();
    await refreshModels(true);
  } finally { $('reload').disabled = false; }
});
$('more-threads').addEventListener('click', () => refreshList(true));
$('older').addEventListener('click', () => loadHistory(true));
$('history').addEventListener('scroll', syncLatestButton, { passive: true });
$('latest').addEventListener('click', () => {
  const panel = $('history');
  panel.focus({ preventScroll: true });
  panel.scrollTo({ top: panel.scrollHeight, behavior: reducedMotion.matches ? 'instant' : 'smooth' });
  syncLatestButton();
});
// One searchable dialog serves the conversation list and the two project entry points.
const picker = $('picker');
let pickerMode = '', searchProject = '', searchArchived = false, searchTimer, searchRequest, searchCursor;

function searchProjects(term) {
  const matches = state.projects.filter(project => {
    if (pickerMode === 'target' && !project.roots.some(folder => folder.ready)) return false;
    return [project.name, ...project.roots.map(folder => folder.label)]
      .some(value => value.toLocaleLowerCase().includes(term.toLocaleLowerCase()));
  });
  const results = $('picker-results');
  results.replaceChildren();
  if (pickerMode === 'filter' && !term) {
    const all = actionButton('全部项目', 'folderOpen', 'result', () => { picker.close(); filterProject(''); });
    all.setAttribute('aria-current', String(!state.filter));
    results.append(all);
  }
  const selected = pickerMode === 'target' ? state.start : state.filter;
  for (const kind of ['project', 'folder']) {
    const items = matches.filter(project => project.kind === kind);
    if (!items.length) continue;
    results.append(make('h3', (kind === 'project' ? '本机项目' : '其他目录') + ' · ' + items.length, 'menu-title'));
    for (const project of items) {
      const row = actionButton(project.name, 'folder', 'result', () => {
        if (state.pending) return;
        picker.close();
        if (pickerMode === 'filter') return filterProject(project.id);
        if (state.start === project.id) return;
        saveDraft(); assignStart(project.id); restoreDraft(); menus(); header(); controls(); projectHome();
        if (state.filter && state.filter !== project.id) {
          state.filter = project.id; menus(); listView(); void refreshList();
        }
        void refreshModels();
      });
      row.setAttribute('aria-current', String(project.id === selected));
      const detail = project.roots.map(folder => folder.label + (folder.ready ? '' : '（不可用）')).join(' · ');
      row.title = detail;
      row.querySelector('span').append(make('small', detail));
      row.append(make('small', String(state.archived ? project.archived : project.active), 'result-count'));
      results.append(row);
    }
  }
  $('picker-count').textContent = matches.length ? '' : '没有找到匹配的项目或目录';
}

async function searchPicker(append = false) {
  const term = $('search').value.trim();
  searchRequest?.abort();
  show($('picker-more'), false);
  if (!append) $('picker-scroll').scrollTop = 0;
  if (pickerMode !== 'chat') return searchProjects(term);
  const request = searchRequest = new AbortController();
  const results = $('picker-results');
  if (!append) results.replaceChildren();
  $('picker-count').textContent = '正在搜索…';
  try {
    const page = await api('threads' + query({ q: term, project: searchProject, archived: searchArchived ? '1' : '',
      cursor: append ? searchCursor : '' }), undefined, request.signal);
    if (request.signal.aborted || !picker.open) return;
    searchCursor = page.cursor;
    $('picker-count').textContent = page.total ? page.total + ' 条聊天' : '没有匹配的聊天';
    results.append(...page.threads.map(thread => threadButton(thread, true)));
    show($('picker-more'), Boolean(searchCursor));
  } catch (error) {
    if (!request.signal.aborted) $('picker-count').textContent = error.message;
  }
}

function setSearchArchive(archived) {
  searchArchived = archived;
  for (const button of $('picker-scopes').children) {
    button.setAttribute('aria-pressed', String((button.dataset.scope === 'archived') === archived));
  }
}
function openPicker(mode, project = '') {
  if (!state.ready || state.pending || picker.open) return;
  closeMenu();
  pickerMode = mode;
  searchProject = project;
  const chatting = mode === 'chat';
  const hint = chatting ? (state.keyMode ? '搜索聊天标题' : '搜索聊天标题、项目或路径') : '搜索项目名称或路径';
  $('picker-title').textContent = group(project)?.name || (chatting ? '搜索聊天' : mode === 'filter' ? '全部项目' : '选择项目');
  $('search').value = '';
  $('search').placeholder = hint;
  $('search').setAttribute('aria-label', hint);
  show($('picker-scopes'), chatting);
  setSearchArchive(state.archived);
  picker.showModal();
  $('search').focus();
  void searchPicker();
}

$('find').addEventListener('click', () => openPicker('chat'));
$('project-more').addEventListener('click', () => openPicker('chat', state.filter));
$('projects').addEventListener('click', () => openPicker('filter'));
$('start-project').addEventListener('click', () => openPicker('target'));
$('picker-close').addEventListener('click', () => picker.close());
$('picker-more').addEventListener('click', () => void searchPicker(true));
for (const button of $('picker-scopes').children) {
  button.addEventListener('click', () => {
    setSearchArchive(button.dataset.scope === 'archived');
    void searchPicker();
  });
}
$('search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchRequest?.abort();
  $('picker-results').replaceChildren();
  show($('picker-more'), false);
  searchTimer = setTimeout(() => void searchPicker(), pickerMode === 'chat' ? 180 : 70);
});
picker.addEventListener('keydown', event => {
  if (event.isComposing || !['Enter', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
  const items = [...$('picker-results').querySelectorAll('button')];
  if (!items.length) return;
  const index = items.indexOf(event.target);
  if (event.target !== $('search') && index < 0) return;
  if (event.key === 'Enter') {
    if (index < 0) { event.preventDefault(); items[0].click(); }
    return;
  }
  event.preventDefault();
  const next = event.key === 'ArrowDown' ? index + 1 : index - 1;
  (items[next] || $('search')).focus();
});
picker.addEventListener('close', () => {
  clearTimeout(searchTimer);
  searchRequest?.abort();
  $('search').value = '';
  $('picker-results').replaceChildren();
});
for (const dialog of [picker, $('manage-dialog')]) {
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
      dialog.close();
    }
  });
}

function filterProject(id) {
  if (state.pending) return;
  phone?.browse(id);
  closeDrawer();
  if (state.tab !== 'codex') switchTab('codex');
  state.filter = id;
  choose(null, id);
  $('codex').scrollTop = 0;
  void refreshList();
  if (id && !root()?.ready) note('项目目录暂不可用，可以查看历史聊天。');
}

$('clear-filter').addEventListener('click', () => {
  state.filter = '';
  menus(); listView();
  void refreshList();
});
$('project-toggle').addEventListener('click', () => {
  const expand = $('project-toggle').getAttribute('aria-expanded') === 'false';
  $('project-list').inert = !expand;
  $('project-list').classList.toggle('folded', !expand);
  $('project-toggle').setAttribute('aria-expanded', String(expand));
});
for (const button of $('archive-menu').children) {
  button.addEventListener('click', () => {
    closeMenu(true);
    state.archived = button.dataset.archived === 'true';
    menus();
    void refreshList();
  });
}
$('start-root').addEventListener('change', event => {
  saveDraft(); state.root = event.target.value; restoreDraft(); menus(); header(); controls(); void refreshModels();
});
let composing = false, compositionEnded = -Infinity;
$('prompt').addEventListener('compositionstart', () => { composing = true; });
$('prompt').addEventListener('compositionend', () => {
  composing = false;
  compositionEnded = performance.now();
});
$('prompt').addEventListener('input', () => {
  if ($('notice').dataset.code === 'released') note();
  draftControls();
  fitPrompt(true);
});
$('prompt').addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.defaultPrevented) return;
  // IMEs may commit via keyCode 229, or end composition just before keydown.
  if (composing || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (event.repeat || performance.now() - compositionEnded < 40 || $('send').disabled) return;
  $('composer').requestSubmit($('send'));
});
$('codex-tab')?.addEventListener('click', () => switchTab('codex'));
$('chat-tab')?.addEventListener('click', () => switchTab('chat'));

// A wait belongs to this page only. No background jobs or stored drafts.
function waitForOriginal() {
  if (!canFork() || state.waiting || composing || $('send').disabled) return;
  const target = state.details;
  state.waiting = {
    id: state.id, text: $('prompt').value, model: state.modelWanted || baselineModel(),
    effort: state.effortWanted, workspace: target.workspace, write: target.write, archived: target.archived,
  };
  note();
  controls();
  void loadHistory(false, { quiet: true, followUp: true });
}

function cancelWait() {
  state.waiting = null;
  controls();
}

function sendWhenReleased(intent) {
  if (state.waiting !== intent || document.hidden || desktopBusy() || state.pending || state.running) return;
  const target = state.details;
  const unchanged = !state.keyMode && state.tab === 'codex' && state.id === intent.id &&
    target?.ready && target.workspace === intent.workspace && target.write === intent.write &&
    target.archived === intent.archived && $('prompt').value === intent.text &&
    (state.modelWanted || baselineModel()) === intent.model && state.effortWanted === intent.effort;
  // Consume before the POST. A second live frame or a late history response
  // must not trigger another send, even if the desktop immediately reopens.
  state.waiting = null;
  state.busyRejected = false;
  controls();
  if (!unchanged || $('send').disabled || composing) {
    note('对话状态已变化，已取消等待。请检查草稿后再发送。');
    return;
  }
  void sendMessage();
}

async function sendMessage(fork = false) {
  if (state.pending || composing || (fork ? !canFork() || $('fork').disabled : $('send').disabled)) return;
  if (phone) return phone.submit();
  if (!fork && !state.keyMode && desktopBusy()) {
    // Enter never silently opts in to a deferred send or a copy.
    animate($('fork-choice'), [{ opacity: .6 }, { opacity: 1 }], 180);
    void loadHistory(false, { quiet: true, followUp: true });
    return;
  }
  if (fork) state.waiting = null;
  const text = $('prompt').value.trim();
  if (!text) return;
  note();
  const refocus = document.activeElement === $('prompt') || !mobile.matches;
  state.pending = true; controls();
  try {
    const body = state.id ? { text, fork, restore: Boolean(state.details?.archived) }
      : state.keyMode ? { text } : { text, project: state.start, root: state.root };
    // Pin the model shown on the page, even if the upstream default changes
    // between opening the composer and revalidating a paid send.
    if (state.keyMode) body.model = state.modelWanted || baselineModel();
    else if (state.modelKey === draftKey() && (state.modelWanted || state.effortWanted)) {
      body.model = state.modelWanted || baselineModel();
      if (state.effortWanted) body.effort = state.effortWanted;
    }
    const key = draftKey(), payload = JSON.stringify(body), previous = state.requests.get(key);
    if (state.paired) {
      body.requestId = previous?.payload === payload ? previous.id : crypto.randomUUID();
      state.requests.set(key, { payload, id: body.requestId });
    }
    const result = await api(state.id ? threadPath() + '/messages' : 'threads', body);
    if (!result.id) throw new Error('未收到发送回执，已为你保留草稿。请检查会话后再试。');
    state.requests.delete(key);
    $('prompt').value = '';
    state.archived = false;
    if (!state.id && state.filter && state.filter !== state.start) state.filter = state.start;
    state.modelWanted = state.effortWanted = state.beforePersistent = '';
    choose(result.id, null, { ...result, text });
    void refresh();
    if (result.forked) note('已在副本中发送。');
  } catch (error) {
    if (error.code === 'thread_busy' && state.id && !state.keyMode) {
      state.busyRejected = true;
      void loadHistory(false, { quiet: true, followUp: true });
    }
    if (error.code === 'model_unavailable') void refreshModels(true);
    if (error.code === 'bridge_busy') void refresh();
    if (error.code !== 'thread_busy' || !state.id || state.keyMode) note(error.message, error.code);
  } finally {
    state.pending = false; controls();
    if (refocus && !$('prompt').disabled && document.activeElement?.matches('body, #send, #fork, #prompt')) {
      $('prompt').focus({ preventScroll: true });
    }
  }
}
$('composer').addEventListener('submit', event => { event.preventDefault(); void sendMessage(); });
// Keep the composer in place between pressing Send and submitting while the keyboard is open.
$('send').addEventListener('pointerdown', event => {
  if (document.body.classList.contains('keyboard-open') && document.activeElement === $('prompt')) event.preventDefault();
});
$('wait-original').addEventListener('click', waitForOriginal);
$('cancel-wait').addEventListener('click', () => {
  cancelWait();
  $('prompt').focus({ preventScroll: true });
});
window.addEventListener('pagehide', () => { if (state.waiting) cancelWait(); });
$('fork').addEventListener('click', () => { void sendMessage(true); });
$('stop').addEventListener('click', async () => {
  if (!state.id || !state.running) return;
  const target = state.generation, last = state.current.at(-1);
  $('stop').disabled = true;
  try {
    await api(threadPath() + '/stop', { turnId: last?.id });
    if (target !== state.generation) return;
    if (state.keyMode && last && state.current.at(-1)?.id === last.id && state.running) {
      state.current[state.current.length - 1] = { ...last, status: 'interrupted' };
      state.running = false;
      if (state.runningThread === state.id) state.runningThread = null;
      render(); listView();
    }
    await loadHistory(false, { followUp: true, quiet: state.keyMode });
  } catch (error) { if (target === state.generation) note(error.message); }
  finally { $('stop').disabled = false; }
});
$('private-form')?.addEventListener('submit', event => {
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
      else if ((state.keyMode || phone) && Date.now() - lastStatusAt >= (state.runningThread && !state.running ? 4000 : 30_000)) {
        try { updateStatus(await api('status')); }
        catch {
          $('connection').className = 'connection';
          $('connection').textContent = '连接中断，正在重试';
        }
      }
      if (state.id) {
          // A healthy stream already reconciles on connect, new turns and completion.
          // Keep checking queued submissions promptly even when no text changes.
          const historyInterval = state.keyMode || (phone && !phone.waitingThread) ? 45_000 : 6500;
          if (!feed?.open || Date.now() - lastHistoryAt >= historyInterval) {
          void loadHistory(false, { quiet: Boolean(state.details) });
        }
        connectFeed();
      }
    }
  } finally { setTimeout(tick, state.running ? 1100 : state.desktopRunning ? 2000 : 6500); }
}
function resumeSync() {
  if (document.hidden || state.tab !== 'codex') return;
  if (state.keyMode && state.ready && Date.now() - lastStatusAt > 5000) {
    void api('status').then(updateStatus).catch(() => {});
  }
  void loadHistory(false, { quiet: true, followUp: true });
  connectFeed();
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopFeed();
  else resumeSync();
});
window.addEventListener('online', resumeSync);
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
function bootWorkbench() {
  phone?.init();
  settleLayout();
  render();
  void tick();
}
if (phone) void phone.ready.then(bootWorkbench);
else bootWorkbench();

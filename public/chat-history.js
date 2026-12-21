'use strict';

(() => {
  const archiveFile = $('archive-file');
  const results = $('archive-results');
  const list = $('archive-list');
  const search = $('archive-search');
  const detail = $('archive-detail');
  const heading = $('archive-title');
  const messages = $('archive-messages');
  const earlier = $('archive-earlier');
  const original = $('archive-original');
  const status = $('archive-status');
  const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' });
  const keyOf = value => value.normalize('NFKC').toLocaleLowerCase();
  const chatId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  let worker, items = [], selected = null, selectedMessages = [], start = 0, visible = 40;

  function reset(text = '') {
    worker?.terminate();
    worker = null;
    items = [];
    selected = null;
    selectedMessages = [];
    messages.replaceChildren();
    list.replaceChildren();
    search.value = '';
    visible = 40;
    show(results, false);
    show(detail, false);
    show($('archive-clear'), false);
    status.textContent = text;
  }

  function drawList() {
    const filter = keyOf(search.value.trim());
    const matching = items.filter(item => item.key.includes(filter));
    const fragment = document.createDocumentFragment();
    for (const item of matching.slice(0, visible)) {
      const button = make('button', undefined, 'thread');
      button.type = 'button';
      button.title = item.title;
      button.setAttribute('aria-current', String(item.id === selected?.id));
      button.append(make('span', item.title, 'thread-title'));
      if (item.updated) button.append(make('small', date.format(item.updated)));
      button.addEventListener('click', () => openConversation(item, button));
      fragment.append(button);
    }
    if (!matching.length) fragment.append(make('p', '没有找到匹配的对话。', 'archive-empty'));
    list.replaceChildren(fragment);
    show($('archive-more'), matching.length > visible);
    $('archive-count').textContent = filter ? matching.length + ' 条匹配' : items.length + ' 条对话';
  }

  function openConversation(item, button) {
    if (selected?.id === item.id) { detail.scrollIntoView({ block: 'nearest' }); return; }
    selected = item;
    selectedMessages = [];
    list.querySelector('[aria-current=true]')?.setAttribute('aria-current', 'false');
    button.setAttribute('aria-current', 'true');
    heading.textContent = item.title;
    show(earlier, false);
    messages.replaceChildren(make('p', '正在读取消息…', 'archive-empty'));
    if (item.remoteId && chatId.test(item.remoteId)) original.href = 'https://chatgpt.com/c/' + item.remoteId;
    else original.removeAttribute('href');
    show(original, original.hasAttribute('href'));
    show(detail, true);
    if (matchMedia('(max-width: 800px)').matches) detail.scrollIntoView({ block: 'start' });
    heading.focus({ preventScroll: true });
    worker?.postMessage({ type: 'read', id: item.id });
  }

  function prependPage(end) {
    start = Math.max(0, end - 35);
    const fragment = document.createDocumentFragment();
    for (const message of selectedMessages.slice(start, end)) {
      const article = make('article', undefined, 'message ' + message.role);
      article.append(make('span', message.role === 'user' ? '你' : 'ChatGPT', 'speaker'), messageContent(message));
      fragment.append(article);
    }
    messages.prepend(fragment);
    show(earlier, start > 0);
  }

  function readFiles(files) {
    reset('正在读取导出文件…');
    show($('archive-clear'), true);
    let reader;
    try { reader = new Worker(new URL('./history-worker.js?v=11', document.baseURI)); }
    catch { reset('此浏览器暂时无法读取文件，请换一个浏览器再试。'); return; }
    worker = reader;
    reader.onmessage = ({ data }) => {
      if (worker !== reader) return;
      if (data.type === 'error') reset(data.message);
      if (data.type === 'list') {
        items = data.items.map(item => ({ ...item, key: keyOf(item.title) }));
        status.textContent = '已载入 ' + items.length + ' 条对话。';
        drawList();
        show(results, true);
      }
      if (data.type === 'detail' && selected?.id === data.id) {
        selectedMessages = data.messages;
        messages.replaceChildren();
        if (selectedMessages.length) prependPage(selectedMessages.length);
        else messages.append(make('p', '这个对话没有可显示的文字消息。', 'archive-empty'));
      }
    };
    reader.onerror = () => { if (worker === reader) reset('无法加载历史读取功能，请刷新网页后重试。'); };
    reader.postMessage({ type: 'load', files });
  }

  $('archive-choose').addEventListener('click', () => archiveFile.click());
  archiveFile.addEventListener('change', () => {
    const files = Array.from(archiveFile.files);
    archiveFile.value = '';
    if (files.length) readFiles(files);
  });
  $('archive-clear').addEventListener('click', () => {
    reset('已清除当前页面导入的历史。');
    $('archive-choose').focus();
  });
  search.addEventListener('input', () => { visible = 40; drawList(); });
  $('archive-more').addEventListener('click', () => { visible += 40; drawList(); });
  earlier.addEventListener('click', () => prependPage(start));
  $('archive-back').addEventListener('click', () => {
    const current = list.querySelector('[aria-current=true]');
    $('archive-browser').scrollIntoView({ block: 'start' });
    (current || search).focus({ preventScroll: true });
  });
})();

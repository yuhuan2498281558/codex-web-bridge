'use strict';

const fileLimit = 96 * 1024 * 1024;
const importLimit = 192 * 1024 * 1024;
const exportName = /(?:^|\/)conversations(?:[-_]?\d+)?\.json$/i;
const chatId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
let conversations = [];

class ImportError extends Error {}

function displayMessage(message) {
  const role = message?.author?.role;
  const content = message?.content;
  if ((role !== 'assistant' && role !== 'user') || message.channel === 'analysis' ||
      message.metadata?.is_visually_hidden_from_conversation || message.metadata?.is_user_system_message ||
      (role === 'assistant' && message.recipient && message.recipient !== 'all') ||
      !['text', 'multimodal_text'].includes(content?.content_type)) return null;
  const parts = Array.isArray(content.parts) ? content.parts : [];
  let text = parts.map(part => {
    if (typeof part === 'string') return part;
    if (typeof part?.text === 'string') return part.text;
    if (part && typeof part === 'object') return '［附件］';
    return '';
  }).join('\n').trim();
  if (!text && typeof content.text === 'string') text = content.text.trim();
  if (!text) return null;
  if (text.length > 100000) text = text.slice(0, 100000) + '\n［这条消息过长，剩余内容请在导出文件中查看。］';
  return { role, text };
}

function currentPath(entry) {
  const nodes = entry.mapping;
  let cursor = entry.current_node;
  if (typeof cursor !== 'string' || !Object.hasOwn(nodes, cursor)) {
    let last = -Infinity;
    for (const [id, node] of Object.entries(nodes)) {
      if (!node || node.children?.length) continue;
      const time = Number(node.message?.create_time) || 0;
      if (time >= last) { cursor = id; last = time; }
    }
  }
  const messages = [], seen = new Set();
  while (typeof cursor === 'string' && Object.hasOwn(nodes, cursor) && !seen.has(cursor)) {
    seen.add(cursor);
    const node = nodes[cursor];
    const item = displayMessage(node?.message);
    if (item) messages.push(item);
    cursor = node?.parent;
  }
  return messages.reverse();
}

function collect(json, result, ids) {
  let value;
  try { value = JSON.parse(json); }
  catch { throw new ImportError('选中的聊天 JSON 无法读取。请重新下载导出文件。'); }
  const entries = Array.isArray(value) ? value
    : Array.isArray(value?.conversations) ? value.conversations
    : value?.mapping ? [value] : [];
  for (const entry of entries) {
    if (!entry?.mapping || typeof entry.mapping !== 'object' || Array.isArray(entry.mapping)) continue;
    const remoteId = [entry.conversation_id, entry.id].find(id => typeof id === 'string' && chatId.test(id)) || null;
    const time = Number(entry.update_time || entry.create_time) || 0;
    const updated = Number.isFinite(time) && time > 0 && time < 1e13 ? time * (time < 1e11 ? 1000 : 1) : null;
    const previous = remoteId && ids.get(remoteId.toLowerCase());
    if (previous && previous.updated >= updated) continue;
    const conversation = {
      title: (typeof entry.title === 'string' ? entry.title.trim().slice(0, 240) : '') || '未命名对话',
      remoteId, updated, messages: currentPath(entry),
    };
    if (previous) result[previous.index] = conversation;
    else result.push(conversation);
    if (remoteId) ids.set(remoteId.toLowerCase(), { updated, index: previous ? previous.index : result.length - 1 });
  }
}

async function load(files) {
  const result = [], ids = new Map();
  let size = 0;
  const countBytes = bytes => {
    if (!Number.isSafeInteger(bytes) || bytes > fileLimit || size + bytes > importLimit) {
      throw new ImportError('聊天历史太大。请解压 ZIP，分批选择较小的 conversations JSON 文件。');
    }
    size += bytes;
  };
  for (const file of files) {
    if (/\.json$/i.test(file.name)) {
      countBytes(file.size);
      collect(await file.text(), result, ids);
    } else if (/\.zip$/i.test(file.name)) {
      if (!self.zip) importScripts('./zip.min.js?v=2.28.0');
      const { ZipReader, BlobReader } = self.zip;
      const reader = new ZipReader(new BlobReader(file), { useWebWorkers: false });
      try {
        for await (const entry of reader.getEntriesGenerator()) {
          if (entry.directory || !exportName.test(entry.filename)) continue;
          if (entry.encrypted) throw new ImportError('请选择 ChatGPT 官方下载的原始 ZIP 或解压后的聊天 JSON。');
          countBytes(entry.uncompressedSize);
          const decoder = new TextDecoder('utf-8', { fatal: true });
          const chunks = [];
          let actual = 0;
          const writer = new WritableStream({
            write(bytes) {
              actual += bytes.length;
              if (actual > entry.uncompressedSize) throw new ImportError('ZIP 中的聊天文件不完整，请重新下载。');
              chunks.push(decoder.decode(bytes, { stream: true }));
            },
          });
          await entry.getData(writer, { useWebWorkers: false, checkCrc32: true });
          chunks.push(decoder.decode());
          collect(chunks.join(''), result, ids);
        }
      } finally {
        await reader.close();
      }
    } else {
      throw new ImportError('请选择 ChatGPT 官方导出的 ZIP 或聊天 JSON 文件。');
    }
  }
  if (!result.length) throw new ImportError('没有找到聊天记录。请选择官方 ZIP，或其中的 conversations JSON 文件。');
  conversations = result.sort((a, b) => (b.updated || 0) - (a.updated || 0));
  postMessage({ type: 'list', items: conversations.map(({ title, updated, remoteId }, id) =>
    ({ id, title, updated, remoteId })) });
}

self.addEventListener('message', async ({ data }) => {
  if (data?.type === 'load' && Array.isArray(data.files) && data.files.every(file => file instanceof File)) {
    try { await load(data.files); }
    catch (error) {
      postMessage({ type: 'error', message: error instanceof ImportError ? error.message :
        '无法读取这个导出文件，请确认下载完整，或试试解压后的聊天 JSON。' });
    }
  }
  if (data?.type === 'read' && Number.isSafeInteger(data.id) && conversations[data.id]) {
    postMessage({ type: 'detail', id: data.id, messages: conversations[data.id].messages });
  }
});

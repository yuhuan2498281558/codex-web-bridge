import { createHash, timingSafeEqual } from 'node:crypto';

export const bad = (status, message, code) => Object.assign(new Error(message), { status, code });
export const equal = (a, b) => {
  const digest = value => createHash('sha256').update(value).digest();
  return typeof a === 'string' && timingSafeEqual(digest(a), digest(b));
};
export function secret(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{24,128}$/.test(value)) {
    throw new Error('Set ' + label + ' to a random value of 24 to 128 URL-safe characters');
  }
  return value;
}
export function port(value, fallback) {
  const number = Number(value || fallback);
  if (!Number.isInteger(number) || number < 1024 || number > 65535) throw new Error('Invalid port');
  return number;
}

export function trustedOrigin(address) {
  const url = new URL(address);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('请填写独立的 HTTPS 站点来源（含协议和可选端口，不含路径），或使用默认回环地址。');
  }
  return url;
}

export function routeFor(method, url) {
  const cursor = url.searchParams.get('cursor') ?? undefined;
  if (cursor && cursor.length > 4096) throw bad(400, '分页参数过长');
  if (method === 'GET' && url.pathname === '/api/status') return { action: 'status' };
  if (method === 'GET' && url.pathname === '/api/projects') {
    return { action: 'projects', fresh: url.searchParams.get('refresh') === '1' };
  }
  if (method === 'GET' && url.pathname === '/api/models') {
    const id = url.searchParams.get('thread') || undefined;
    const project = url.searchParams.get('project') || undefined;
    const root = url.searchParams.get('root') || undefined;
    if ((id && !/^[a-f0-9-]{36}$/i.test(id)) || (project && !/^[pw]-[a-f0-9]{32}$/.test(project)) ||
        (root && !/^[a-f0-9]{32}$/.test(root))) throw bad(400, '模型列表参数无效');
    return { action: 'models', id, project, root };
  }
  if (url.pathname === '/api/threads') {
    if (method === 'GET') {
      const project = url.searchParams.get('project');
      const search = url.searchParams.get('q')?.trim();
      if (project && !/^[pw]-[a-f0-9]{32}$/.test(project)) throw bad(400, '项目参数无效');
      if (search && search.length > 160) throw bad(400, '搜索词过长');
      return { action: 'list', cursor, project, search, archived: url.searchParams.get('archived') === '1' };
    }
    if (method === 'POST') return { action: 'send' };
  }
  const path = /^\/api\/threads\/([a-f0-9-]{36})(?:\/(messages|stop|live|download|edit))?$/i.exec(url.pathname);
  if (path) {
    const [, id, sub] = path;
    if (method === 'GET' && !sub) return { action: 'history', id, cursor };
    if (method === 'GET' && sub === 'live') return { action: 'live', id };
    if (method === 'POST' && sub === 'messages') return { action: 'send', id };
    if (method === 'POST' && sub === 'stop') return { action: 'stop', id };
    if (method === 'POST' && sub === 'edit') return { action: 'edit', id };
    if (method === 'POST' && sub === 'download') return { action: 'download', id };
  }
  throw bad(404, '地址不存在');
}

export async function body(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw bad(415, '请求必须使用 JSON');
  }
  if (Number(request.headers['content-length']) > 65536) throw bad(413, '请求太大');
  let size = 0, chunks = [];
  for await (const bytes of request) {
    size += bytes.length;
    if (size > 65536) throw bad(413, '请求太大');
    chunks.push(bytes);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks, size)); } catch { throw bad(400, '无法读取请求'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad(400, '无法读取请求');
  return value;
}

export const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};
export function reply(response, status, payload) {
  response.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

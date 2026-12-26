import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { bad, body, equal, reply, routeFor, trustedOrigin } from './http.mjs';
import { diagramAssets, loadAssets, serveAsset, serveLive } from './web-common.mjs';

const publicFiles = new Set(['/style.css', '/login.js', '/icon.svg', ...diagramAssets]);
const digest = value => createHash('sha256').update(value).digest('hex');
const compactCode = text => typeof text === 'string' ? text.replace(/[-\s]/g, '').toUpperCase() : '';
const maxSessions = 10;

export function pairingCode() {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  return Array.from(randomBytes(16), byte => alphabet[byte & 31]).join('').match(/.{4}/g).join('-');
}

// Multiple tabs and a lost HTTP reply must not create two paid turns.
// Cache only fingerprints and acknowledgement metadata, never prompt text.
export function sends() {
  const entries = new Map();
  return (route, data, request) => {
    const key = data.requestId;
    if (typeof key !== 'string' || !/^[a-f0-9-]{36}$/i.test(key)) throw bad(400, '缺少发送编号，请刷新页面。');
    const fingerprint = digest(JSON.stringify([route.id, data]));
    const now = Date.now();
    for (const [id, entry] of entries) if (entry.until < now) entries.delete(id);
    const prior = entries.get(key);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw bad(409, '发送编号与消息内容不符，请刷新页面。');
      return prior.result;
    }
    if (entries.size >= 128) throw bad(429, '短时间内发送次数过多，请稍后再试。');
    const entry = { fingerprint, until: now + 10 * 60_000 };
    entries.set(key, entry);
    entry.result = Promise.resolve().then(request).catch(error => {
      // A known rejection did not create a turn. An ambiguous transport error
      // is kept until expiry so that an automatic retry cannot resend it.
      if (error.status >= 400 && error.status < 500) entries.delete(key);
      throw error;
    });
    return entry.result;
  };
}

export function createLocalServer({ agent, code, address, sessionSeconds = 12 * 3600 }) {
  const origin = trustedOrigin(address);
  const secure = origin.protocol === 'https:';
  const cookieName = (secure ? '__Host-' : '') + 'codex_bridge_' + (origin.port || (secure ? 443 : 80));
  const cookie = (token, seconds) => cookieName + '=' + token +
    '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + seconds + (secure ? '; Secure' : '');
  const assets = loadAssets();
  const sessions = new Map();
  const sendOnce = sends();
  const failures = [];
  const password = compactCode(code);
  if (!/^[2-9A-HJ-NP-Z]{16}$/.test(password)) throw new Error('本机配对码格式无效。');

  function revoke(id) {
    const session = sessions.get(id);
    if (!session) return;
    clearTimeout(session.timer);
    sessions.delete(id);
    session.controller.abort();
  }

  function login(input, response, existing) {
    const now = Date.now();
    while (failures.length && failures[0] <= now - 60_000) failures.shift();
    if (failures.length >= 8) {
      response.setHeader('Retry-After', '60');
      throw bad(429, '尝试次数过多，请一分钟后再试。');
    }
    if (!equal(compactCode(input.code), password)) {
      failures.push(now);
      throw bad(401, '配对码不正确，请查看运行桥接的电脑。');
    }
    if (existing) revoke(existing);
    if (sessions.size >= maxSessions) revoke(sessions.keys().next().value);
    const token = randomBytes(32).toString('base64url');
    const id = digest(token);
    const timer = setTimeout(() => revoke(id), sessionSeconds * 1000);
    timer.unref();
    sessions.set(id, { timer, controller: new AbortController(), expires: now + sessionSeconds * 1000 });
    response.setHeader('Set-Cookie', cookie(token, sessionSeconds));
    return reply(response, 200, { ok: true });
  }

  const server = createServer({ requestTimeout: 20_000, headersTimeout: 10_000, maxHeaderSize: 12_000 },
    async (request, response) => {
      try {
        const h = request.headers;
        const method = request.method;
        if (h.host !== origin.host || !request.url?.startsWith('/') || request.url.startsWith('//')) {
          throw bad(403, '访问地址不匹配，请使用本机配置的入口。');
        }
        const url = new URL(request.url, origin);
        if (url.origin !== origin.origin) throw bad(403, '来源不匹配');
        const path = url.pathname;
        const token = h.cookie?.split(';').map(x => x.trim()).find(x => x.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
        const sessionId = token && digest(token);
        const session = sessions.get(sessionId);
        const authenticated = session && session.expires > Date.now();
        if (method === 'GET' && path === '/') {
          return serveAsset(assets, authenticated ? '/' : '/login.html', request, response);
        }
        if (method === 'GET' && assets.has(path) && (authenticated || publicFiles.has(path))) {
          return serveAsset(assets, path, request, response);
        }
        if (h['x-chat-bridge'] !== '1' || (h['sec-fetch-site'] && h['sec-fetch-site'] !== 'same-origin') ||
            ((h.origin || method === 'POST') && h.origin !== origin.origin)) {
          throw bad(403, '来源不匹配，请从桥接页面重试。');
        }
        if (path === '/api/login' && method === 'POST') return login(await body(request), response, sessionId);
        if (!authenticated) throw bad(401, '请重新配对。', 'pair_required');
        if (path === '/api/logout' && method === 'POST') {
          revoke(sessionId);
          response.setHeader('Set-Cookie', cookie('', 0));
          return reply(response, 200, { ok: true });
        }
        const route = routeFor(method, url);
        if (route.action === 'download') throw bad(403, '单机模式未开放文件下载。');
        if (route.action === 'live') return await serveLive(agent, route, response, session.controller.signal);
        const data = method === 'POST' ? await body(request) : undefined;
        if (session.controller.signal.aborted) throw bad(401, '请重新配对。', 'pair_required');
        if (route.action === 'stop' && (typeof data.turnId !== 'string' || !data.turnId)) {
          throw bad(400, '请刷新后停止当前轮次。');
        }
        const run = () => agent.request(route, data);
        const result = await (route.action === 'send' ? sendOnce(route, data, run) : run());
        if (session.controller.signal.aborted) throw bad(401, '请重新配对。', 'pair_required');
        return reply(response, 200, route.action === 'status' ? { ...result, paired: true } : result);
      } catch (error) {
        if (!response.destroyed && !response.headersSent) {
          return reply(response, error.status || 502, { error: error.status ? error.message :
            '本机 Codex 暂时不可用，请检查登录状态与 CLI 版本。',
          ...(error.status && error.code ? { code: error.code } : {}) });
        }
        if (!response.destroyed) response.end();
      }
    });
  server.maxConnections = 80;
  server.shutdown = () => {
    for (const id of sessions.keys()) revoke(id);
    agent.close();
    server.close();
    server.closeAllConnections();
  };
  return server;
}

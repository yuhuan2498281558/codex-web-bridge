import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { makeAgent } from './agent.mjs';
import { attachment, maxDownloadBytes } from './files.mjs';
import { bad, body, equal, headers, port, reply, routeFor, secret } from './http.mjs';
import { loadAssets, serveAsset, serveLive, liveType, liveHeaders } from './web-common.mjs';

const role = process.argv[2];
const env = process.env;
const key = secret(env.BRIDGE_LINK_KEY, 'BRIDGE_LINK_KEY');
const agentPort = port(env.BRIDGE_AGENT_PORT, 18732);
const webPort = port(env.BRIDGE_WEB_PORT, 18731);
const agent = role === 'agent' ? makeAgent(env) : null;
let origin, login, assets;
if (role === 'web') {
  origin = new URL(env.BRIDGE_ORIGIN || 'http://127.0.0.1:' + webPort);
  if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' &&
      (origin.hostname === '127.0.0.1' || origin.hostname === 'localhost'))) {
    throw new Error('BRIDGE_ORIGIN must use HTTPS or be a local development address');
  }
  const password = secret(env.BRIDGE_WEB_PASSWORD, 'BRIDGE_WEB_PASSWORD');
  login = 'Basic ' + Buffer.from('bridge:' + password).toString('base64');
  assets = loadAssets();
}
if (!agent && !assets) throw new Error('Usage: node bridge.mjs agent|web');
const fileHeaders = { ...headers, 'Content-Type': 'application/octet-stream', 'X-Accel-Buffering': 'no' };

async function proxyLive(url, response) {
  const abort = new AbortController();
  const close = () => abort.abort();
  const connectionTimeout = setTimeout(close, 25000);
  response.once('close', close);
  try {
    const upstream = await fetch('http://127.0.0.1:' + agentPort + url.pathname, {
      headers: { Authorization: 'Bearer ' + key }, signal: abort.signal, redirect: 'error',
    }).catch(() => { throw bad(503, '暂时无法建立实时连接'); });
    clearTimeout(connectionTimeout);
    if (!upstream.ok) {
      return reply(response, upstream.status, await upstream.json().catch(() => ({ error: '实时连接不可用' })));
    }
    if (!upstream.body || !upstream.headers.get('content-type')?.startsWith(liveType)) {
      throw bad(502, '本机桥接未提供实时更新');
    }
    if (response.destroyed) return;
    response.writeHead(200, liveHeaders);
    response.socket?.setNoDelay(true);
    response.flushHeaders();
    await pipeline(Readable.fromWeb(upstream.body), response);
  } finally {
    clearTimeout(connectionTimeout);
    response.off('close', close);
    abort.abort();
  }
}

const server = createServer({ requestTimeout: 20000, headersTimeout: 10000, maxHeaderSize: 12000 },
  async (request, response) => {
    try {
      if (!request.url?.startsWith('/') || request.url.startsWith('//')) throw bad(400, '地址无效');
      const url = new URL(request.url, 'http://127.0.0.1');
      if (agent) {
        if (!equal(request.headers.authorization, 'Bearer ' + key)) throw bad(401, '无法验证桥接连接');
        const route = routeFor(request.method, url);
        if (route.action === 'live') return await serveLive(agent, route, response);
        const input = request.method === 'POST' ? await body(request) : undefined;
        if (route.action === 'download') {
          const file = await agent.request(route, input);
          try {
            if (response.destroyed) return;
            response.writeHead(200, { ...fileHeaders, 'Content-Length': file.size,
              'Content-Disposition': attachment(file.name) });
            return await pipeline(file.stream, response);
          } finally { file.close(); }
        }
        return reply(response, 200, await agent.request(route, input));
      }

      if (request.headers.host !== origin.host || request.headers['sec-fetch-site'] === 'cross-site'
          && url.pathname.startsWith('/api/')) throw bad(403, '来源不匹配');
      if (!equal(request.headers.authorization, login)) {
        response.setHeader('WWW-Authenticate', 'Basic realm="Chat Context Bridge", charset="UTF-8"');
        return reply(response, 401, { error: '请输入桥接网站的账号和密码' });
      }
      if (request.method === 'GET' && assets.has(url.pathname)) {
        return serveAsset(assets, url.pathname, request, response);
      }
      const route = routeFor(request.method, url);
      if (request.headers['x-chat-bridge'] !== '1' ||
        (request.headers.origin && request.headers.origin !== origin.origin) ||
        (request.method === 'POST' && request.headers.origin !== origin.origin)) {
        throw bad(403, '来源不匹配');
      }
      if (route.action === 'live') return await proxyLive(url, response);
      const input = request.method === 'POST' ? await body(request) : undefined;
      const forwarded = await fetch('http://127.0.0.1:' + agentPort + url.pathname + url.search, {
        method: request.method,
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: input ? JSON.stringify(input) : undefined,
        signal: AbortSignal.timeout(85000), redirect: 'error',
      }).catch(() => { throw bad(503, '本机桥接离线。请确认电脑在线且桥接程序正在运行。'); });
      if (route.action === 'download' && forwarded.ok) {
        const size = forwarded.headers.get('content-length') || '';
        const disposition = forwarded.headers.get('content-disposition') || '';
        if (!forwarded.body || !/^\d+$/.test(size) || Number(size) > maxDownloadBytes ||
            !disposition.startsWith('attachment;') || forwarded.headers.get('content-type') !== fileHeaders['Content-Type']) {
          await forwarded.body?.cancel();
          throw bad(502, '本机没有返回可下载的文件。');
        }
        response.writeHead(200, { ...fileHeaders, 'Content-Length': size, 'Content-Disposition': disposition });
        return await pipeline(Readable.fromWeb(forwarded.body), response);
      }
      const result = await forwarded.json().catch(() => {
        throw bad(502, '本机返回了无法读取的响应');
      });
      return reply(response, forwarded.status, result);
    } catch (error) {
      if (!response.destroyed && !response.headersSent) {
        reply(response, error.status || 502, {
          error: error.status ? error.message : '目前无法读取本机 Codex，请确认本机已经登录。',
          ...(error.status && error.code ? { code: error.code } : {}),
        });
      }
    }
  });

server.maxConnections = 80;
server.listen(agent ? agentPort : webPort, '127.0.0.1', () => {
  console.log(role + ' ready on 127.0.0.1:' + (agent ? agentPort : webPort));
});
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  agent?.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
});

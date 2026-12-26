import { createServer } from 'node:http';
import { bad, body, reply, routeFor, trustedOrigin } from '../http.mjs';
import { diagramAssets, loadAssets, serveAsset, serveLive } from '../web-common.mjs';
import { accessControl } from './access.mjs';
import { conversations } from './conversations.mjs';
import { appendFrame } from './frames.mjs';

const publicAssets = new Set(['/style.css', '/key-login.js', '/icon.svg', ...diagramAssets]);
const internalAssets = new Set(['/login.html', '/login.js', '/key-login.html']);

export function createKeyServer(options) {
  const { address, providers, demoKeys } = options;
  const origin = trustedOrigin(address);
  if (demoKeys && origin.protocol !== 'http:') throw new Error('演示模式仅允许回环地址。');
  const access = accessControl({ ...options, origin });
  const chats = conversations(options);
  const streams = new Map();
  const assets = loadAssets({ keyMode: true });
  const bootstrap = { demo: Boolean(demoKeys), providers: [...providers.values()].map(({ id, label }) => ({ id, label })) };
  const server = createServer({ requestTimeout: 20_000, headersTimeout: 10_000, maxHeaderSize: 12_000 },
    async (request, response) => {
      try {
        const h = request.headers, method = request.method;
        if (h.host !== origin.host || !request.url?.startsWith('/') || request.url.startsWith('//')) {
          throw bad(403, '请使用已配置的工作台地址。');
        }
        const url = new URL(request.url, origin);
        if (url.origin !== origin.origin) throw bad(403, '来源不匹配。');
        const path = url.pathname;
        const session = access.find(request);
        response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
        if (method === 'GET' && path === '/') {
          return serveAsset(assets, access.valid(session) ? '/' : '/key-login.html', request, response, session?.view);
        }
        if (method === 'GET' && assets.has(path) && !internalAssets.has(path) && (access.valid(session) || publicAssets.has(path))) {
          return serveAsset(assets, path, request, response);
        }
        if (h['x-chat-bridge'] !== '1' || (h['sec-fetch-site'] && h['sec-fetch-site'] !== 'same-origin') ||
            ((h.origin || method === 'POST') && h.origin !== origin.origin)) {
          throw bad(403, '来源不匹配。');
        }
        if (method === 'GET' && path === '/api/bootstrap') return reply(response, 200, bootstrap);
        if (method === 'POST' && path === '/api/login') {
          await access.login(request, response, await body(request));
          if (!response.destroyed) return reply(response, 200, { ok: true });
          return;
        }
        if (!access.valid(session) || session.view !== h['x-bridge-view']) {
          throw bad(401, '登录状态已更改，请刷新页面。', 'pair_required');
        }
        if (method === 'POST' && path === '/api/logout') {
          access.logout(response, session);
          return reply(response, 200, { ok: true });
        }
        const route = routeFor(method, url);
        if (route.action === 'download') throw bad(404, '地址不存在。');
        if (route.action === 'live') {
          const count = streams.get(session.owner) || 0;
          if (count >= 3) throw bad(429, '同一把 Key 的实时页面过多，已改用定时刷新。');
          streams.set(session.owner, count + 1);
          const live = { async request(params) {
            await access.verifySession(session);
            return chats.request(session, params);
          } };
          try {
            return await serveLive(live, route, response, session.controller.signal,
              h['x-bridge-stream'] === 'delta-v1' ? appendFrame : undefined, 64);
          } finally {
            const remaining = streams.get(session.owner) - 1;
            if (remaining) streams.set(session.owner, remaining);
            else streams.delete(session.owner);
          }
        }
        const input = method === 'POST' ? await body(request) : undefined;
        // The already-authenticated owner must be able to interrupt a local
        // job even if the upstream catalogue is now offline or rate-limited.
        // The owner, thread and exact turn are still checked by conversations.
        if (route.action === 'stop') {
          if (!access.valid(session)) throw bad(401, '登录状态已更改，请刷新页面。', 'pair_required');
          return reply(response, 200, await chats.request(session, route, input));
        }
        // Check the Key against its own node again before every billable turn.
        await access.verifySession(session, route.action === 'send');
        if (response.destroyed) return;
        const result = await chats.request(session, route, input);
        return reply(response, 200, route.action === 'status' ? { ...result, demo: Boolean(demoKeys) } : result);
      } catch (error) {
        if (!response.destroyed && !response.headersSent) {
          if (error.status === 429) response.setHeader('Retry-After', '60');
          return reply(response, error.status || 502, {
            error: error.status ? error.message : '桥接暂时不可用，请稍后再试。',
            ...(error.status && error.code ? { code: error.code } : {}),
          });
        }
        if (!response.destroyed) response.end();
      }
    });
  server.maxConnections = 128;
  server.shutdown = async () => {
    access.close();
    server.close();
    server.closeAllConnections();
    await chats.close();
  };
  return server;
}

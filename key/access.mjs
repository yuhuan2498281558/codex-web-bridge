import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { bad } from '../http.mjs';
import { ownerFor, providerVerifier } from './provider.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const expired = () => bad(401, '登录已过期，请重新输入 Key。', 'pair_required');

export function accessControl({ secret, providers, origin, demoKeys, sessionSeconds = 8 * 3600,
  recheckMs = 60_000, verify = providerVerifier() }) {
  const secure = origin.protocol === 'https:';
  const name = secure ? '__Host-codex-key' : 'codex-key-' + origin.port;
  const sessions = new Map(), attempts = new Map(), activeChecks = new Map();
  let pending = 0;
  const cookie = (token, seconds) => name + '=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' +
    seconds + (secure ? '; Secure' : '');
  const find = request => {
    const token = request.headers.cookie?.split(';').map(item => item.trim())
      .find(item => item.startsWith(name + '='))?.slice(name.length + 1);
    return token && sessions.get(hash(token));
  };

  function revoke(session) {
    if (!session || !sessions.delete(session.id)) return;
    session.controller.abort();
    session.key = '';
    clearTimeout(session.timer);
  }

  function valid(session) {
    return Boolean(session?.key && !session.controller.signal.aborted && session.expires > Date.now());
  }

  function limit(request) {
    const now = Date.now();
    const client = secure && isIP(request.headers['x-real-ip']) ? request.headers['x-real-ip'] : request.socket.remoteAddress;
    if (pending >= 12) throw bad(429, '正在验证的请求过多，请稍后再试。');
    for (const [id, value] of attempts) if (value.until <= now) attempts.delete(id);
    let entry = attempts.get(client);
    if (!entry) {
      if (attempts.size >= 2048) throw bad(429, '请求过多，请稍后再试。');
      entry = { count: 0, until: now + 60_000 };
      attempts.set(client, entry);
    }
    if (++entry.count > 10) throw bad(429, '尝试次数过多，请一分钟后再试。');
    return entry;
  }

  async function login(request, response, data) {
    const attempt = limit(request);
    const provider = providers.get(data.provider);
    const key = demoKeys ? demoKeys.get(data.demo) : typeof data.key === 'string' ? data.key.trim() : '';
    pending++;
    try {
      const catalog = await verify(provider, key);
      if (response.destroyed) return;
      const owner = ownerFor(secret, provider, key);
      const token = randomBytes(32).toString('base64url');
      const session = { id: hash(token), view: randomBytes(16).toString('hex'), provider, key, owner, catalog, controller: new AbortController(),
        checked: Date.now(), expires: Date.now() + sessionSeconds * 1000 };
      revoke(find(request));
      const sameOwner = [...sessions.values()].filter(value => value.owner === owner);
      if (sameOwner.length >= 6) revoke(sameOwner[0]);
      if (sessions.size >= 1024) revoke(sessions.values().next().value);
      sessions.set(session.id, session);
      session.timer = setTimeout(() => revoke(session), sessionSeconds * 1000);
      session.timer.unref();
      attempt.count--;
      response.setHeader('X-Bridge-View', session.view);
      response.setHeader('Set-Cookie', cookie(token, sessionSeconds));
    } finally { pending--; }
  }

  async function verifySession(session, force = false) {
    if (!valid(session)) throw expired();
    if (!force && Date.now() - session.checked < recheckMs) return;
    let checking = activeChecks.get(session.owner);
    if (!checking) {
      checking = verify(session.provider, session.key).finally(() => activeChecks.delete(session.owner));
      activeChecks.set(session.owner, checking);
    }
    try {
      const catalog = await checking;
      if (!valid(session)) throw expired();
      session.catalog = catalog;
      session.checked = Date.now();
    } catch (error) {
      if (error.code === 'invalid_key' || error.code === 'no_models') {
        for (const candidate of sessions.values()) if (candidate.owner === session.owner) revoke(candidate);
        throw expired();
      }
      throw error;
    }
  }

  return {
    find, valid, login, verifySession,
    logout(response, session) { revoke(session); response.setHeader('Set-Cookie', cookie('', 0)); },
    close() { for (const session of sessions.values()) revoke(session); },
  };
}

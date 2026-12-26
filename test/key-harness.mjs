import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { History } from '../key/history.mjs';
import { providersFrom } from '../key/provider.mjs';
import { createKeyServer } from '../key/server.mjs';
import { loopbackModel } from './loopback-model.mjs';

export const keyA = 'synthetic-A-' + randomBytes(16).toString('hex');
export const keyB = 'synthetic-B-' + randomBytes(16).toString('hex');

export async function nextPort() {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const port = s.address().port;
  s.close(); await once(s, 'close');
  return port;
}

export function browser(address) {
  let cookie = '', view = '';
  async function raw(path, payload, headers = {}, options = {}) {
    return fetch(address + '/api/' + path, {
      method: payload === undefined ? 'GET' : 'POST', body: JSON.stringify(payload), signal: AbortSignal.timeout(20_000),
      headers: { 'X-Chat-Bridge': '1', 'X-Bridge-View': view, Origin: address, 'Content-Type': 'application/json',
        Cookie: cookie, ...headers }, ...options,
    });
  }
  async function login(key = keyA, provider = 'first') {
    const response = await raw('login', { provider, key });
    assert.equal(response.status, 200, 'login ' + response.status);
    cookie = response.headers.get('set-cookie').split(';')[0];
    view = response.headers.get('x-bridge-view');
    assert.ok(view);
    return response;
  }
  async function api(path, payload) {
    if (payload && (path === 'threads' || path.endsWith('/messages'))) payload.requestId ??= randomUUID();
    const response = await raw(path, payload);
    const value = await response.json();
    if (!response.ok) throw Object.assign(new Error(value.error), { code: value.code, status: response.status });
    return value;
  }
  return { raw, login, api, header: () => ({ Cookie: cookie, 'X-Bridge-View': view }) };
}

export async function until(check, timeout = 15_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const result = await check();
    if (result) return result;
    await sleep(40);
  }
  throw new Error('Timed out waiting for expected state');
}

export async function fixture(options = {}) {
  const secret = options.secret || randomBytes(32);
  const valid = new Set([keyA, keyB]);
  const provider = options.provider || await loopbackModel({ models: ['gpt-5.4', 'gpt-5.4-mini'],
    accept: auth => auth?.startsWith('Bearer ') && valid.has(auth.slice(7)), ...options.modelOptions });
  const providers = providersFrom(['first', 'second'].map(id => ({
    id, label: id, baseUrl: provider.base, models: options.allowedModels,
  })), { allowLocal: true });
  const port = await nextPort();
  const address = 'http://127.0.0.1:' + port;
  const history = new History(options.db || ':memory:');
  const runner = async ({ text }, update) => { update('收到 ' + text); return 'completed'; };
  const server = createKeyServer({ secret, address, providers, history, runner, ...options });
  server.listen(port, '127.0.0.1'); await once(server, 'listening');
  return { address, server, valid, history, secret, provider,
    async close() { await server.shutdown(); history.close(); if (!options.provider) provider.close(); },
    user: () => browser(address) };
}

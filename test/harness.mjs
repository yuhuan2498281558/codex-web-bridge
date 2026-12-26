import { once } from 'node:events';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { createLocalServer, pairingCode } from '../local-server.mjs';

export async function testBridge(agent, { sessionSeconds, ...extra } = {}) {
  const findPort = createServer().listen(0, '127.0.0.1');
  await once(findPort, 'listening');
  const port = findPort.address().port;
  findPort.close();
  await once(findPort, 'close');
  const address = 'http://127.0.0.1:' + port;
  const code = pairingCode();
  const server = createLocalServer({ agent, code, address, sessionSeconds, ...extra });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  let cookie = '';
  function raw(path, payload, headers = {}, options = {}) {
    return fetch(address + '/api/' + path, {
      method: payload === undefined ? 'GET' : 'POST', body: JSON.stringify(payload), signal: AbortSignal.timeout(30_000),
      headers: { 'X-Chat-Bridge': '1', Origin: address, 'Content-Type': 'application/json', Cookie: cookie, ...headers }, ...options,
    });
  }
  async function login() {
    const response = await raw('login', { code });
    if (!response.ok) throw new Error('Failed to pair');
    cookie = response.headers.get('set-cookie').split(';')[0];
    return response;
  }
  async function api(path, payload) {
    if (payload && (path === 'threads' || path.endsWith('/messages'))) payload.requestId ??= randomUUID();
    const response = await raw(path, payload);
    const value = await response.json();
    if (!response.ok) throw Object.assign(new Error(value.error), { status: response.status, code: value.code });
    return value;
  }
  return { address, code, login, api, raw, close: () => server.shutdown() };
}

import { strict as assert } from 'node:assert';
import { request } from 'node:http';
import test from 'node:test';
import { fixture, keyA } from './key-harness.mjs';

// Emulate the HTTP bytes *after* VMR TLS termination on loopback. No
// certificate installation, DNS resolution, SSH or live host involved.
test('VMR origin, HSTS-ready secure session, reverse proxy Host and browser session binding', async () => {
  const origin = 'https://chat.example.test';
  const site = await fixture({ address: origin });
  const send = (path, data, headers = {}) => new Promise((resolve, reject) => {
    const req = request(site.address + '/api/' + path, { method: data ? 'POST' : 'GET',
      headers: { Host: 'chat.example.test', Origin: origin, 'Content-Type': 'application/json',
        'X-Chat-Bridge': '1', 'Sec-Fetch-Site': 'same-origin', 'X-Real-IP': '192.0.2.10', ...headers } }, res => {
      let body = '';
      res.setEncoding('utf8').on('data', part => { body += part; }).on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(data ? JSON.stringify(data) : undefined);
  });
  try {
    assert.equal((await send('bootstrap', null, { Host: 'localhost' })).status, 403);
    assert.equal((await send('bootstrap', null, { Origin: 'https://wrong.example.test' })).status, 403);
    const login = await send('login', { key: keyA, provider: 'first' });
    assert.equal(login.status, 200);
    const header = login.headers['set-cookie'][0];
    assert.match(header, /^__Host-codex-key=/);
    assert.match(header, /Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
    assert.ok(!header.includes(keyA) && !login.body.includes(keyA));
    const auth = { Cookie: header.split(';')[0], 'X-Bridge-View': login.headers['x-bridge-view'] };
    assert.equal((await send('status', null, auth)).status, 200);
    assert.equal((await send('status', null, { ...auth, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await send('logout', {}, auth)).status, 200);
    assert.equal((await send('status', null, auth)).status, 401);
  } finally { await site.close(); }
});

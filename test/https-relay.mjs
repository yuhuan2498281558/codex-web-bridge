import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as forward } from 'node:http';
import { createServer, request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, keyA, keyB } from './key-harness.mjs';

// HTTPS browser hop and plain HTTP hop after TLS termination. Only local
// listeners, synthetic identities and an ephemeral leaf certificate. No
// trust-store changes, DNS lookups, SSH, production settings or credentials.
const dir = await mkdtemp(join(tmpdir(), 'cwb-relay-'));
const keyfile = join(dir, 'temporary.key'), certfile = join(dir, 'temporary.pem');
let relay, site, release;
try {
  execFileSync('openssl', ['req', '-config', '-', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-addext', 'subjectAltName=DNS:relay.example.test', '-keyout', keyfile, '-out', certfile],
  { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'],
    input: '[req]\ndistinguished_name = dn\nprompt = no\n[dn]\nCN = relay.example.test\n' });
  const cert = await readFile(certfile);
  relay = createServer({ key: await readFile(keyfile), cert, minVersion: 'TLSv1.2' }, (req, res) => {
    const back = forward(site.address + req.url, { method: req.method, headers: {
      ...req.headers, host, 'x-real-ip': '192.0.2.10', 'x-forwarded-proto': 'https',
    } }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      res.flushHeaders();
      reply.pipe(res);
      res.on('close', () => reply.destroy());
    });
    back.on('error', () => res.destroy());
    req.pipe(back);
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const port = relay.address().port, host = 'relay.example.test:' + port, address = 'https://' + host;
  const gate = new Promise(resolve => { release = resolve; });
  site = await fixture({ address, runner: async ({ signal }, update) => {
    update('第一段');
    await Promise.race([gate, once(signal, 'abort')]);
    if (signal.aborted) return 'interrupted';
    update('第一段，第二段');
    await delay(500);
    return 'completed';
  } });

  // Dial loopback directly. Verify certificate chain and DNS name via SNI.
  const connect = (path, fields, session = {}) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, servername: 'relay.example.test', ca: cert,
      method: fields ? 'POST' : 'GET', path, agent: false, signal: AbortSignal.timeout(7000),
      headers: { Host: host, Origin: address, 'X-Chat-Bridge': '1', 'X-Bridge-Stream': 'delta-v1',
        'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', ...session },
    }, response => {
      if (!response.socket.authorized) return reject(new Error('Untrusted test certificate'));
      resolve(response);
    });
    req.on('error', reject);
    req.end(fields ? JSON.stringify(fields) : undefined);
  });
  async function read(path, fields, session, expected = 200) {
    const response = await connect(path, fields, session);
    assert.equal(response.statusCode, expected);
    let text = '';
    response.setEncoding('utf8');
    for await (const chunk of response) text += chunk;
    assert.ok(!text.includes(keyA) && !text.includes(keyB));
    return { headers: response.headers, text };
  }
  async function login(key) {
    const { headers } = await read('/api/login', { provider: 'first', key });
    const cookie = headers['set-cookie'][0];
    assert.match(cookie, /^__Host-codex-key=.*; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
    const session = { Cookie: cookie.split(';')[0] };
    const { text } = await read('/', null, session);
    const view = text.match(/name="bridge-view" content="([a-f0-9]+)"/)?.[1];
    assert.ok(view && view === headers['x-bridge-view']);
    return { ...session, 'X-Bridge-View': view };
  }
  assert.match((await read('/')).text, /使用 API Key 登录/);
  const a = await login(keyA), b = await login(keyB);
  console.log('PASS verified TLS, reverse-proxied sign-in, Secure cookies and session-bound HTML');
  const receipt = await read('/api/threads', { text: 'local relay', requestId: randomUUID() }, a);
  const path = '/api/threads/' + JSON.parse(receipt.text).id;
  await read(path, null, b, 404);
  const stream = await connect(path + '/live', null, a);
  assert.equal(stream.statusCode, 200);
  assert.equal(stream.headers['x-accel-buffering'], 'no');
  let buffer = '', first = false, delta = false, complete = false;
  stream.setEncoding('utf8');
  for await (const chunk of stream) {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const frame = JSON.parse(line);
      if (frame.type === 'snapshot' && frame.running) {
        assert.equal(frame.turns.at(-1).messages.at(-1).text, '第一段');
        first = true;
        // Completion is impossible until the client receives partial text.
        release();
      } else if (frame.type === 'delta') {
        assert.equal(frame.text, '，第二段');
        delta = true;
      } else if (frame.type === 'snapshot' && !frame.running) {
        assert.equal(frame.turns.at(-1).messages.at(-1).text, '第一段，第二段');
        complete = true;
      }
    }
    if (complete) break;
  }
  assert.ok(first && delta && complete);
  await read('/api/logout', {}, a);
  await read(path, null, a, 401);
  console.log('PASS partial reply arrived before completion, delta reconciled, other Key and logged-out page denied');
  console.log('Verified two loopback hops only. No real VMR, HAProxy, SSH or paid requests.');
} finally {
  release?.();
  relay?.close();
  relay?.closeAllConnections();
  await site?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 4 });
}

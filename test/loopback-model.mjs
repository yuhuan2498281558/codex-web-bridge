import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// Deterministic Responses fixture, only bound to a random loopback port.
// No model credentials and no outbound calls are used.
export async function loopbackModel({ onCall, accept, publicList = false, models = ['gpt-5.4'], slowRound = 3,
  responseStatus } = {}) {
  const calls = [];
  const controller = new AbortController();
  const server = createServer(async (request, response) => {
    const path = request.url.split('?')[0];
    if (accept && !(publicList && path === '/v1/models') && !accept(request.headers.authorization)) {
      response.writeHead(401, { 'Content-Type': 'application/json' });
      return response.end(JSON.stringify({ error: 'fixture authentication required' }));
    }
    if (request.method === 'GET' && path === '/v1/models') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      return response.end(JSON.stringify({ object: 'list', data: models.map(id => ({ id, object: 'model' })) }));
    }
    if (request.method !== 'POST' || path !== '/v1/responses') {
      response.writeHead(404);
      return response.end();
    }
    request.setEncoding('utf8');
    let raw = '';
    for await (const chunk of request) raw += chunk;
    let payload;
    try { payload = JSON.parse(raw); } catch { payload = {}; }
    const round = calls.length + 1;
    calls.push({ model: payload.model, inputs: payload.input?.length, tools: payload.tools?.length });
    onCall?.(payload, request.headers.authorization);
    const status = responseStatus?.(payload);
    if (status) {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      return response.end(JSON.stringify({ error: { message: 'Private upstream error text', type: 'fixture_error' } }));
    }
    const rid = 'resp_' + randomUUID(), id = 'msg_' + randomUUID();
    const base = { id: rid, object: 'response', model: payload.model || 'gpt-5.4', created_at: 1740000000 };
    const message = { id, type: 'message', role: 'assistant', content: [] };
    const location = { item_id: id, output_index: 0, content_index: 0 };
    const text = '已收到第 ' + round + ' 条测试消息。';
    const part = { type: 'output_text', text, annotations: [] };
    let sequence = 0;
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    const event = (type, data) => {
      if (!response.destroyed) response.write('event: ' + type + '\ndata: ' +
        JSON.stringify({ type, sequence_number: sequence++, ...data }) + '\n\n');
    };
    event('response.created', { response: { ...base, status: 'in_progress', output: [] } });
    event('response.output_item.added', { output_index: 0, item: { ...message, status: 'in_progress' } });
    event('response.content_part.added', { ...location, part: { ...part, text: '' } });
    event('response.output_text.delta', { ...location, delta: text.slice(0, 4) });
    await delay(round === slowRound ? 10_000 : 450, null, { signal: controller.signal }).catch(() => {});
    if (response.destroyed) return;
    event('response.output_text.delta', { ...location, delta: text.slice(4) });
    event('response.output_text.done', { ...location, text });
    event('response.content_part.done', { ...location, part });
    const item = { ...message, status: 'completed', content: [part] };
    event('response.output_item.done', { output_index: 0, item });
    event('response.completed', { response: { ...base, status: 'completed', output: [item],
      usage: { input_tokens: 12, output_tokens: 9, total_tokens: 21 } } });
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    calls, base: 'http://127.0.0.1:' + server.address().port + '/v1',
    close() { controller.abort(); server.close(); server.closeAllConnections(); },
  };
}

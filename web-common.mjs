import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { bad, headers } from './http.mjs';

const webPolicy = headers['Content-Security-Policy']
  .replace("img-src 'self'", "img-src 'self' blob:")
  .concat("; frame-src 'self'; worker-src 'self'");
const diagramPolicy = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts";

// The opaque rendering frame has no access to SameSite=Strict cookies.
// These fixed files contain no application data. Never grant API access or
// allow-same-origin in order to load diagram dependencies.
export const diagramAssets = ['/diagram.html', '/diagram.js', '/mermaid.min.js'];

export function loadAssets({ keyMode = false, phoneMode = false } = {}) {
  const excluded = new Set();
  if (keyMode || phoneMode) for (const path of ['/login.html', '/login.js', '/chat-history.js',
    '/history-worker.js', '/zip.min.js', '/zip.LICENSE.txt']) excluded.add(path);
  if (!keyMode) { excluded.add('/key-login.html'); excluded.add('/key-login.js'); }
  return new Map([
    ['/', ['index.html', 'text/html']],
    ['/login.html', ['login.html', 'text/html']],
    ['/login.js', ['login.js', 'text/javascript']],
    ['/key-login.html', ['key-login.html', 'text/html']],
    ['/key-login.js', ['key-login.js', 'text/javascript']],
    ['/icon.svg', ['icon.svg', 'image/svg+xml']],
    ['/app.js', ['app.js', 'text/javascript']],
    ['/markdown-it.min.js', ['markdown-it.min.js', 'text/javascript']],
    ['/markdown-it.LICENSE.txt', ['markdown-it.LICENSE.txt', 'text/plain']],
    ['/katex.min.js', ['katex.min.js', 'text/javascript']],
    ['/katex.LICENSE.txt', ['katex.LICENSE.txt', 'text/plain']],
    ['/rich.js', ['rich.js', 'text/javascript']],
    ['/diagram.html', ['diagram.html', 'text/html']],
    ['/diagram.js', ['diagram.js', 'text/javascript']],
    ['/mermaid.min.js', ['mermaid.min.js', 'text/javascript']],
    ['/mermaid.LICENSE.txt', ['mermaid.LICENSE.txt', 'text/plain']],
    ['/chat-history.js', ['chat-history.js', 'text/javascript']],
    ['/history-worker.js', ['history-worker.js', 'text/javascript']],
    ['/zip.min.js', ['zip.min.js', 'text/javascript']],
    ['/zip.LICENSE.txt', ['zip.LICENSE.txt', 'text/plain']],
    ['/style.css', ['style.css', 'text/css']],
  ].filter(([path]) => !excluded.has(path)).map(([path, [name, type]]) => {
    let bytes = readFileSync(new URL('public/' + name, import.meta.url));
    if (keyMode && path === '/') {
      bytes = Buffer.from(bytes.toString().replace(/<!-- private-only -->[\s\S]*?<!-- \/private-only -->/g, '')
        .replace('<body>', '<body class="key-mode">')
        .replace('<title>Codex 远程工作台', '<title>Codex 对话工作台'));
    }
    return [path, { type, bytes, gzip: bytes.length > 500000 ? gzipSync(bytes) : null }];
  }));
}

export function serveAsset(assets, path, request, response, view) {
  let { type, bytes, gzip } = assets.get(path);
  if (path === '/' && view) {
    bytes = Buffer.from(bytes.toString().replace('<head>', '<head><meta name="bridge-view" content="' + view + '">'));
    gzip = null;
  }
  const assetHeaders = { ...headers, 'Content-Type': type + '; charset=utf-8' };
  if (path === '/') assetHeaders['Content-Security-Policy'] = webPolicy;
  if (path === '/history-worker.js') {
    assetHeaders['Content-Security-Policy'] = "default-src 'none'; script-src 'self'";
  }
  if (path === '/diagram.html') {
    assetHeaders['Content-Security-Policy'] = diagramPolicy;
    assetHeaders['X-Frame-Options'] = 'SAMEORIGIN';
  }
  const encoding = request.headers['accept-encoding']?.split(',').map(value => value.trim().split(';'));
  const compressed = Boolean(gzip && encoding?.some(([name, q]) => name.trim() === 'gzip' &&
    (q === undefined || Number(q.split('=')[1]) > 0)));
  if (gzip) assetHeaders.Vary = 'Accept-Encoding';
  if (compressed) assetHeaders['Content-Encoding'] = 'gzip';
  response.writeHead(200, assetHeaders);
  return response.end(compressed ? gzip : bytes);
}

export const liveType = 'application/x-ndjson';
export const liveHeaders = { ...headers, 'Content-Type': liveType + '; charset=utf-8', 'X-Accel-Buffering': 'no' };
let streams = 0;

export async function serveLive(agent, route, response, sessionSignal, appendFrame, maxStreams = 12) {
  if (streams >= maxStreams) throw bad(429, '实时连接过多，请关闭不用的对话页');
  streams++;
  const abort = new AbortController();
  const close = () => abort.abort();
  response.once('close', close);
  sessionSignal?.addEventListener('abort', close, { once: true });
  if (sessionSignal?.aborted) close();
  try {
    let snapshot = await agent.request({ action: 'history', id: route.id, compact: true });
    if (abort.signal.aborted) return;
    response.writeHead(200, liveHeaders);
    response.socket?.setNoDelay(true);
    response.flushHeaders();
    let previous, lastFull, heartbeat = 0;
    while (!abort.signal.aborted) {
      const delta = appendFrame?.(previous, snapshot);
      let frame;
      if (delta === undefined) {
        const full = JSON.stringify({ type: 'snapshot', ...snapshot });
        if (full !== lastFull) frame = full;
        lastFull = full;
      } else if (delta) {
        frame = JSON.stringify(delta);
        lastFull = undefined;
      }
      previous = snapshot;
      if (frame || Date.now() - heartbeat > 12000) {
        // Keep idle tunnels open, without queueing updates for a client that stopped reading.
        if (response.writableLength > 1024 * 1024) break;
        response.write((frame || '{"type":"heartbeat"}') + '\n');
        heartbeat = Date.now();
      }
      const interval = snapshot.running ? 160 : snapshot.desktopRunning ? 800 : 2400;
      await delay(interval, undefined, { signal: abort.signal });
      snapshot = await agent.request({ action: 'history', id: route.id, compact: true });
    }
  } catch (error) {
    if (!response.headersSent && !abort.signal.aborted) throw error;
  } finally {
    streams--;
    sessionSignal?.removeEventListener('abort', close);
    response.off('close', close);
    if (!response.destroyed && response.headersSent) response.end();
    else if (!response.destroyed && abort.signal.aborted) response.destroy();
  }
}

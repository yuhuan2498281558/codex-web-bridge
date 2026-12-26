import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader, ZipWriter } from '@zip.js/zip.js';

const root = new URL('../', import.meta.url);
const read = path => readFile(new URL(path, root));
const pkg = JSON.parse(await read('package.json'));
const name = 'Codex-Web-Bridge-' + pkg.version;
const file = new URL('dist/' + name + '.zip', root);
// No recursive copy: only files listed here may reach the public deployment
// package. Local configs, chat DBs, credentials and the desktop agent stay out.
const allow = [
  'README.md', 'LICENSE', 'package.json', 'bridge.keys.example.json', 'start.cmd', 'stop.cmd', 'demo.cmd',
  'http.mjs', 'private-dir.mjs', 'web-common.mjs', 'workspaces.mjs', 'rpc.mjs',
  ...['access', 'codex', 'conversations', 'demo', 'frames', 'history', 'main', 'provider', 'server'].map(n => 'key/' + n + '.mjs'),
  ...['index.html', 'app.js', 'key-login.html', 'key-login.js', 'style.css', 'icon.svg', 'rich.js',
    'diagram.html', 'diagram.js', 'markdown-it.min.js', 'markdown-it.LICENSE.txt', 'katex.min.js', 'katex.LICENSE.txt',
    'mermaid.min.js', 'mermaid.LICENSE.txt'].map(n => 'public/' + n),
  ...['README.md', 'haproxy-http.cfg.example', 'haproxy-tcp.cfg.example', 'ssh_config.example', 'sshd_match.conf.example']
    .map(n => 'deploy/vmr/' + n),
  ...['history.test', 'key-api.test', 'key-codex', 'key-harness', 'loopback-model', 'relay.test', 'https-relay', 'stream-cost']
    .map(n => 'test/' + n + '.mjs'),
];
const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const manifest = [];
for (const path of allow) {
  let bytes = await read(path);
  if (path === 'package.json') {
    const scripts = Object.fromEntries(['start', 'demo', 'stop', 'test', 'test:codex', 'test:relay', 'bench:stream'].map(id => [id, pkg.scripts[id]]));
    bytes = Buffer.from(JSON.stringify({ name: pkg.name, version: pkg.version, private: true, license: 'MIT',
      engines: pkg.engines, scripts }, null, 2) + '\n');
  }
  if (path === 'README.md') {
    bytes = Buffer.from(bytes.toString().split('## 源码验证')[0]
      .replace(/^# Codex Web Bridge[\s\S]*?## 独立 API Key 模式/, '# Codex Web Bridge · 按 Key 独立的对话工作台') +
      '## 交付包自检\n\n本包只包含按 Key 隔离的正式模式、本机演示和离线测试。已带齐前端资源，无需安装 npm 依赖。\n\n' +
      '在解压目录执行 npm test 检查接口和历史，npm run test:codex 检查本机 Codex 对接。\n\n' +
      '可选的 npm run test:relay 使用本机 OpenSSL 1.1.1 以上版本和一次性证书检查 HTTPS 流式转发。以上测试仅使用回环地址。\n');
  }
  if (path === 'public/index.html') {
    bytes = Buffer.from(bytes.toString().replace(/<!-- private-only -->[\s\S]*?<!-- \/private-only -->/g, ''));
  }
  if (path.endsWith('.cmd')) bytes = Buffer.from(bytes.toString().replace(/\r?\n/g, '\r\n'));
  manifest.push(hash(bytes) + '  ' + path);
  await zip.add(name + '/' + path, new Uint8ArrayReader(bytes));
}
await zip.add(name + '/SHA256SUMS.txt', new Uint8ArrayReader(Buffer.from(manifest.join('\n') + '\n')));
const data = await zip.close();
const reader = new ZipReader(new Uint8ArrayReader(data), { useWebWorkers: false });
const entries = await reader.getEntries();
if (entries.length !== allow.length + 1 || entries.some(entry => !entry.filename.startsWith(name + '/') ||
  entry.filename.includes('..') || /(?:\.local\.|\.sqlite|\.key$|\.env|node_modules|^.+\/agent\.mjs)/i.test(entry.filename))) {
  throw new Error('Unexpected package contents');
}
for (const entry of entries) {
  if (entry.filename.endsWith('/SHA256SUMS.txt')) continue;
  const bytes = await entry.getData(new Uint8ArrayWriter(), { checkSignature: true });
  if (!manifest.includes(hash(bytes) + '  ' + entry.filename.slice(name.length + 1))) throw new Error('Digest mismatch');
}
await reader.close();
await mkdir(new URL('dist/', root), { recursive: true });
await writeFile(file, data);
await writeFile(new URL(file.href + '.sha256'), hash(data) + '  ' + name + '.zip\n');
console.log(JSON.stringify({ file: fileURLToPath(file), entries: entries.length, bytes: data.length, sha256: hash(data) }));

import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, unwatchFile, watchFile, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { port, trustedOrigin } from '../http.mjs';
import { privateFolder } from '../private-dir.mjs';
import { resolveCodex } from '../rpc.mjs';
import { checkCodex } from './codex.mjs';
import { History } from './history.mjs';
import { providersFrom } from './provider.mjs';
import { createKeyServer } from './server.mjs';

export function loadConfiguration(file) {
  const config = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const origin = trustedOrigin(config.origin);
  if (origin.protocol !== 'https:') throw new Error('正式 Key 模式必须配置专用 HTTPS 域名。');
  const concurrency = config.concurrency ?? 4;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) throw new Error('concurrency 应为 1 到 16 的整数。');
  return { address: origin.origin, webPort: port(config.port, 18741), concurrency,
    providers: providersFrom(config.providers), codex: config.codex };
}

function privateChild(folder, name) {
  const target = join(folder, name);
  if (!existsSync(target)) mkdirSync(target, { mode: 0o700 });
  if (!lstatSync(target).isDirectory()) throw new Error('数据目录必须是普通本地目录。');
  return target;
}

function identity(folder, file) {
  const path = join(folder, 'owner-id.key');
  if (!existsSync(path)) {
    if (existsSync(file)) throw new Error('历史库的身份密钥缺失。请先恢复同一份备份中的 owner-id.key。');
    writeFileSync(path, randomBytes(32), { mode: 0o600, flag: 'wx' });
  }
  if (!lstatSync(path).isFile()) throw new Error('身份密钥文件类型不正确。');
  const bytes = readFileSync(path);
  if (bytes.length !== 32) throw new Error('身份密钥长度不正确。');
  return bytes;
}

async function main() {
  const { values } = parseArgs({ options: {
    demo: { type: 'boolean' }, config: { type: 'string' }, stop: { type: 'boolean' },
    port: { type: 'string' }, check: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('node key/main.mjs [--demo] [--config <配置文件>] [--port 18741] [--check | --stop]');
    console.log('正式模式需要 bridge.keys.local.json 和 VMR HTTPS 反向代理。--demo 只使用本机模拟节点。');
    return;
  }
  const file = values.config || fileURLToPath(new URL('../bridge.keys.local.json', import.meta.url));
  if (!values.demo && !existsSync(file) && !values.stop) {
    throw new Error('请从 bridge.keys.example.json 准备 bridge.keys.local.json，或运行 npm run demo 体验本机演示。');
  }
  const conf = !values.demo && !(values.stop && values.port) && existsSync(file) ? loadConfiguration(file) : {};
  const webPort = port(values.port, conf.webPort || 18741);
  const folder = privateFolder();
  const flag = join(folder, 'web-' + webPort + '.running');
  if (values.stop) {
    if (existsSync(flag)) { unlinkSync(flag); console.log('已通知桥接停止，运行中的回复将中断。'); }
    else console.log('此端口没有运行中的 Key 桥接。');
    return;
  }
  const root = privateChild(folder, 'runtime');
  const binary = resolveCodex(conf.codex || process.env.BRIDGE_CODEX);
  let version;
  try { version = await checkCodex(root, binary); }
  catch { throw new Error('本机 Codex 未通过无工具隔离检查。请更新 Codex，或指定支持 isolatedDynamicTools 的 codex.exe。'); }
  if (values.check) {
    console.log('配置和 Codex ' + version + ' 隔离检查通过。未验证真实 Key 或发起模型请求。');
    return;
  }

  let demo, history, server, closing;
  const marker = randomBytes(16).toString('hex');
  const active = () => {
    try { return readFileSync(flag, 'utf8') === marker; } catch { return false; }
  };
  function shutdown() {
    if (closing) return closing;
    closing = (async () => {
      unwatchFile(flag);
      await server?.shutdown();
      demo?.close();
      history?.close();
      if (active()) unlinkSync(flag);
    })();
    return closing;
  }
  try {
    if (values.demo) {
      const { demoProvider } = await import('./demo.mjs');
      demo = await demoProvider();
    }
    const dir = values.demo ? null : privateChild(folder, 'key-data');
    const db = dir ? join(dir, 'history.sqlite') : ':memory:';
    const secret = dir ? identity(dir, db) : randomBytes(32);
    history = new History(db);
    demo?.seed(history, secret);
    const address = demo ? 'http://127.0.0.1:' + webPort : conf.address;
    server = createKeyServer({ ...conf, address, providers: demo?.providers || conf.providers, demoKeys: demo?.demoKeys,
      secret, history, root, binary, version });
    server.listen(webPort, '127.0.0.1');
    await once(server, 'listening');
    if (existsSync(flag)) unlinkSync(flag);
    writeFileSync(flag, marker, { flag: 'wx', mode: 0o600 });
    watchFile(flag, { interval: 700 }, () => { if (!active()) void shutdown(); });
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    console.log('Codex Web Bridge · ' + version + (demo ? ' · 仅演示，回复来自本机模拟节点' : ' · 独立 Key 模式'));
    console.log('网页入口  ' + address + '/');
    console.log('本机监听  127.0.0.1:' + webPort);
    console.log('按 Ctrl+C 关闭，或使用 npm run stop。');
  } catch (error) {
    await shutdown();
    if (error.code === 'EADDRINUSE') throw new Error('端口已被占用，请检查是否已启动，或更换 --port。');
    throw error;
  }
}
main().catch(error => {
  console.error(error.code === 'ENOENT' ? '缺少文件，请执行 npm ci 并检查配置。' :
    error instanceof SyntaxError ? '配置文件不是有效的 JSON。' : error.message);
  process.exitCode = 1;
});

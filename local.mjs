import { once } from 'node:events';
import { privateFolder } from './private-dir.mjs';
import { existsSync, readFileSync, unlinkSync, watchFile, unwatchFile, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { makeAgent } from './agent.mjs';
import { port } from './http.mjs';
import { createLocalServer, pairingCode } from './local-server.mjs';
import { directory, samePath } from './workspaces.mjs';

const usage = [
  'Codex Web Bridge   node local.mjs [选项]',
  '  --workspace <目录>    指定本机项目，可重复。默认只开放当前目录。',
  '  --write                允许 Codex 修改所选项目，默认只读。',
  '  --all                  显示本机可见的所有项目，只读。',
  '  --port <端口>          绑定 127.0.0.1，默认 18731。',
  '  --codex <程序>         Codex 可执行文件绝对路径。',
  '  --stop                 关闭此端口的本机桥接，会中止桥接任务。',
].join('\n');

function options() {
  const { values } = parseArgs({ options: {
    workspace: { type: 'string', multiple: true }, write: { type: 'boolean' }, all: { type: 'boolean' },
    port: { type: 'string' }, codex: { type: 'string' },
    stop: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return { help: true };
  const path = new URL('./bridge.local.json', import.meta.url);
  const stored = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) : {};
  const webPort = port(values.port ?? stored.port, 18731);
  const folder = privateFolder();
  const codeFile = join(folder, 'pair-' + webPort + '.txt');
  if (values.stop) return { stop: true, codeFile };
  const paths = values.workspace ?? stored.workspaces ?? [process.cwd()];
  if (!Array.isArray(paths) || !paths.length || paths.some(p => typeof p !== 'string' || !p.trim())) {
    throw new Error('workspaces 需要填写至少一个项目目录。');
  }
  const workspaces = paths.map(p => directory(resolve(p)));
  if (workspaces.some(p => !p || samePath(parse(p).root, p) || samePath(p, homedir()))) {
    throw new Error('项目需要是存在的本地文件夹，不能使用整块磁盘或用户主目录。');
  }
  if (values.write && values.all) throw new Error('--all 仅支持只读，请明确指定可写项目。');
  return { workspaces, webPort, codeFile, address: 'http://127.0.0.1:' + webPort,
    env: { BRIDGE_MODE: values.all ? 'all' : 'workspace', BRIDGE_SANDBOX: values.write ? 'workspace-write' : 'read-only',
      BRIDGE_CODEX: values.codex || stored.codex || process.env.BRIDGE_CODEX } };
}

async function main() {
  const { help, stop, workspaces, env, webPort, codeFile, address } = options();
  if (help) return console.log(usage);
  if (stop) {
    if (!existsSync(codeFile)) return console.log('此端口没有正在配对的本机桥接。');
    unlinkSync(codeFile);
    return console.log('本机配对已撤销，桥接将在一秒内停止。');
  }

  const agent = makeAgent(env, { workspaces });
  const code = pairingCode();
  const server = createLocalServer({ agent, code, address });
  let owned = false;
  function matches() {
    try { return readFileSync(codeFile, 'utf8').trim() === code; } catch { return false; }
  }
  function shutdown() {
    unwatchFile(codeFile);
    server.shutdown();
    if (owned && matches()) unlinkSync(codeFile);
    owned = false;
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    server.listen(webPort, '127.0.0.1');
    await once(server, 'listening');
    const status = await agent.request({ action: 'status' });
    if (!server.listening) return;
    if (existsSync(codeFile)) unlinkSync(codeFile);
    writeFileSync(codeFile, code + '\n', { flag: 'wx', mode: 0o600 });
    owned = true;
    // The operator can revoke access from another local terminal. No remote
    // shutdown endpoint and no kill-by-PID that could target another process.
    watchFile(codeFile, { interval: 700 }, () => { if (!matches()) shutdown(); });
    console.log('Codex Web Bridge  ·  ' + status.platform + '  ·  ' + (status.version || 'Codex CLI'));
    console.log('浏览器入口  ' + address);
    console.log('配对码文件  ' + codeFile);
    console.log('项目范围    ' + (env.BRIDGE_MODE === 'all' ? '本机所有可见项目' : workspaces.join(' / ')));
    console.log('文件权限    ' + (status.readOnly ? '只读' : '允许修改所选项目'));
    console.log('按 Ctrl+C 关闭桥接。重启将更换配对码。');
  } catch (error) {
    shutdown();
    if (error.code === 'EADDRINUSE') throw new Error('端口已被占用，请查看已启动的桥接或用 --port 指定其他端口。');
    throw error;
  }
}

main().catch(error => {
  console.error(error.code === 'ENOENT' ? '缺少依赖或程序，请先执行 npm ci 并检查 Codex 安装。'
    : error.rpcCode ? '无法连接 Codex，请检查本机登录状态和版本。' : error.message);
  process.exitCode = 1;
});

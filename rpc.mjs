import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

// An npm .cmd shim requires a shell on Windows. Resolve a native binary instead,
// including when node is started outside an interactive Codex terminal.
export function resolveCodex(explicit, env = process.env) {
  if (explicit && explicit !== 'codex') {
    if (!isAbsolute(explicit) || !existsSync(explicit) || !statSync(explicit).isFile()
        || (process.platform === 'win32' && !/\.exe$/i.test(explicit))) {
      throw new Error('请将 BRIDGE_CODEX 指向本机 Codex 可执行文件的绝对路径（Windows 需要 codex.exe）。');
    }
    return explicit;
  }
  if (process.platform !== 'win32') return 'codex';
  const dirs = (env.PATH || '').split(delimiter).map(s => s.replace(/^"|"$/g, '')).filter(isAbsolute);
  const choices = [env.CODEX_APP_RUNTIME_CLI_PATH, ...dirs.map(dir => join(dir, 'codex.exe'))];
  if (env.LOCALAPPDATA) {
    const desktop = join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
    try {
      const installed = readdirSync(desktop).map(name => join(desktop, name, 'codex.exe'))
        .filter(existsSync).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
      choices.push(...installed);
    } catch { /* CLI-only installation */ }
  }
  if (env.APPDATA) dirs.push(join(env.APPDATA, 'npm'));
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  for (const dir of dirs) {
    const root = join(dir, 'node_modules', '@openai', 'codex');
    for (const pkg of [join(root, 'node_modules', '@openai', 'codex-win32-' + process.arch), root]) {
      for (const bin of ['bin', 'codex']) {
        choices.push(join(pkg, 'vendor', arch + '-pc-windows-msvc', bin, 'codex.exe'));
      }
    }
  }
  const binary = choices.find(file => file && isAbsolute(file) && /\.exe$/i.test(file) && existsSync(file));
  if (!binary) throw new Error('未找到 codex.exe。请安装 Codex CLI，或配置 BRIDGE_CODEX。');
  return binary;
}

function childEnvironment() {
  // Do not convey the parent chat's desktop bindings or bridge secrets to a child.
  return Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^BRIDGE_/i.test(name) && !/^CODEX_(?:MCP_PARENT_|APP_TOOLS_|THREAD_ID$|SESSION_ID$|TOOL_CALL_ID$|INTERNAL_ORIGINATOR_OVERRIDE$|PERMISSION_PROFILE$)/i.test(name)));
}

export class Codex extends EventEmitter {
  constructor(binary, cwd, env = childEnvironment()) {
    super();
    this.pending = new Map();
    this.counter = 0;
    this.closed = false;
    this.process = spawn(binary, ['app-server', '--stdio'], {
      cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env,
    });
    let chunks = [], bytes = 0;
    this.process.stdout.on('data', chunk => {
      let start = 0;
      for (let end; start < chunk.length; start = end + 1) {
        end = chunk.indexOf(10, start);
        const part = chunk.subarray(start, end === -1 ? chunk.length : end);
        bytes += part.length;
        if (bytes > 32 * 1024 * 1024) return this.close();
        chunks.push(part);
        if (end === -1) break;
        try { this.receive(JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'))); }
        catch { this.close(); return; }
        chunks = []; bytes = 0;
      }
    });
    this.process.on('error', () => this.finish());
    this.process.stdin.on('error', () => this.finish());
    this.process.on('close', () => this.finish());
  }

  async initialize() {
    const initialized = await this.call('initialize', {
      clientInfo: { name: 'codex_web_bridge', title: 'Codex 远程工作台', version: '1.5.0' },
      capabilities: { experimentalApi: true },
    });
    this.codexHome = initialized.codexHome;
    this.version = initialized.userAgent?.match(/\/(\d+\.\d+\.\d+[-.\w]*)/)?.[1];
    this.send({ method: 'initialized' });
    return this;
  }

  receive(message) {
    if (message.method && Object.hasOwn(message, 'id')) {
      const decisions = {
        'item/commandExecution/requestApproval': { decision: 'decline' },
        'item/fileChange/requestApproval': { decision: 'decline' },
        'item/permissions/requestApproval': { permissions: {}, scope: 'turn' },
        'mcpServer/elicitation/request': { action: 'decline' },
      };
      if (Object.hasOwn(decisions, message.method)) {
        this.send({ id: message.id, result: decisions[message.method] });
      } else {
        this.send({ id: message.id, error: { code: -32601, message: 'Not available in the bridge' } });
      }
    } else if (message.method) {
      this.emit('notification', message.method, message.params || {});
    } else if (this.pending.has(message.id)) {
      const entry = this.pending.get(message.id);
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(Object.assign(new Error(message.error.message), { rpcCode: message.error.code }));
      else entry.resolve(message.result);
    }
  }

  send(message) {
    if (this.closed) throw new Error('Codex connection closed');
    this.process.stdin.write(JSON.stringify(message) + '\n');
  }

  call(method, params) {
    if (this.closed) return Promise.reject(new Error('Codex connection closed'));
    return new Promise((resolve, reject) => {
      const id = ++this.counter;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Codex request timed out'));
        this.close();
      }, 25000);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  close() { if (!this.closed) this.process.kill(); }

  finish() {
    if (this.closed) return;
    this.closed = true;
    if (this.process.exitCode === null && this.process.signalCode === null) this.process.kill();
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error('Codex connection closed'));
    }
    this.pending.clear();
    this.emit('closed');
  }
}

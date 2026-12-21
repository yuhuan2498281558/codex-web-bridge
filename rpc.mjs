import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

export class Codex extends EventEmitter {
  constructor(binary, cwd) {
    super();
    this.pending = new Map();
    this.counter = 0;
    this.closed = false;
    this.process = spawn(binary, ['app-server', '--stdio'], {
      cwd, stdio: ['pipe', 'pipe', 'ignore'],
      env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('BRIDGE_'))),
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
      clientInfo: { name: 'chat_context_bridge', title: '对话接续', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    });
    this.codexHome = initialized.codexHome;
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
      if (message.error) entry.reject(new Error(message.error.message));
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

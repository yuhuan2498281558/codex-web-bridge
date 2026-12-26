import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Codex } from '../rpc.mjs';
import { directory, samePath } from '../workspaces.mjs';

export const isolationError = '本机 Codex 不支持所需的隔离模式，未发送模型请求。请联系管理员更新 Codex。';

function childEnv(root, home, key) {
  // Explicit allowlist. Never inherit the desktop's credentials, session
  // handles, provider overrides, proxy variables, hooks or plugin bindings.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(?:PATH|SystemRoot|WINDIR|COMSPEC|PATHEXT|SystemDrive|ProgramFiles|ProgramData|LANG|LC_ALL)$/i.test(name)));
  return Object.assign(env, {
    CODEX_HOME: home, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, XDG_CONFIG_HOME: root,
    XDG_CACHE_HOME: root, XDG_DATA_HOME: root, TMP: root, TEMP: root, TMPDIR: root, CWB_MODEL_KEY: key,
  });
}

function configText(baseUrl, model) {
  return [
    'model_provider = "key_bridge"', 'model = ' + JSON.stringify(model),
    'sandbox_mode = "read-only"', 'approval_policy = "never"', 'web_search = "disabled"',
    'check_for_update_on_startup = false', '[history]', 'persistence = "none"',
    '[features]', 'plugins = false', 'apps = false', 'shell_tool = false', 'hooks = false', 'memories = false',
    '[model_providers.key_bridge]', 'name = "Private Codex bridge"',
    'base_url = ' + JSON.stringify(baseUrl), 'wire_api = "responses"', 'env_key = "CWB_MODEL_KEY"',
    'requires_openai_auth = false', 'supports_websockets = false', 'request_max_retries = 0', 'stream_max_retries = 0',
  ].join('\n');
}

const input = text => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const output = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const unavailable = () => Object.assign(new Error(isolationError), { reason: 'isolation' });

const quotaErrors = new Set(['usageLimitExceeded', 'sessionBudgetExceeded', 'apiKeySpendLimitExceeded',
  'projectSpendLimitExceeded', 'organizationSpendLimitExceeded', 'gatewaySpendLimitExceeded', 'rateLimitExceeded']);

function failure(info) {
  // Different Codex builds report HTTP 429 as a connection error, a
  // retry-limit error, or a named limit. Never relay raw provider errors.
  const status = info?.httpConnectionFailed?.httpStatusCode ?? info?.responseStreamConnectionFailed?.httpStatusCode ??
    info?.responseStreamDisconnected?.httpStatusCode ?? info?.responseTooManyFailedAttempts?.httpStatusCode;
  if (status === 429 || status === 402 || quotaErrors.has(info)) return 'quota';
  if (status === 401 || status === 403 || info === 'unauthorized') return 'invalid_key';
  if (info === 'contextWindowExceeded') return 'context_limit';
  if (info === 'modelNotFound') return 'model_unavailable';
  return 'failed';
}

async function isolated({ root, binary, baseUrl, model, key, signal }, run) {
  // Windows TEMP may use the 8.3 form while Codex reports the long path.
  const runtime = directory(root);
  if (!runtime) throw unavailable();
  const dir = await mkdtemp(join(runtime, 'turn-'));
  let client;
  const abort = () => client?.close();
  try {
    const home = join(dir, 'codex'), cwd = join(dir, 'workspace');
    await mkdir(home, { mode: 0o700 });
    await mkdir(cwd, { mode: 0o700 });
    await writeFile(join(home, 'config.toml'), configText(baseUrl, model), { mode: 0o600, flag: 'wx' });
    signal.throwIfAborted();
    client = new Codex(binary, cwd, childEnv(dir, home, key));
    signal.addEventListener('abort', abort, { once: true });
    await client.initialize();
    if (!samePath(client.codexHome, home)) throw unavailable();
    const { config } = await client.call('config/read', { cwd, includeLayers: false });
    const provider = config.model_providers?.key_bridge;
    if (config.model_provider !== 'key_bridge' || provider?.base_url !== baseUrl || provider.env_key !== 'CWB_MODEL_KEY' ||
        provider.requires_openai_auth === true) throw unavailable();
    const result = await client.call('thread/start', {
      cwd, model, modelProvider: 'key_bridge', ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only',
      isolatedDynamicTools: true, dynamicTools: [], environments: [], runtimeWorkspaceRoots: [],
      baseInstructions: 'You are Codex, a coding assistant in a text conversation. Answer in the user’s language.',
      developerInstructions: 'This is an isolated web chat. No tools, shell, desktop or project files are available. Use only the conversation provided.',
    });
    // Older builds silently ignore unknown fields. Only an explicit positive
    // acknowledgement of the tool-free ephemeral policy allows a paid turn.
    if (result.isolatedDynamicTools !== true || !result.thread?.ephemeral || result.modelProvider !== 'key_bridge' ||
        result.sandbox?.type !== 'readOnly' || result.sandbox.networkAccess !== false ||
        result.approvalPolicy !== 'never' || result.instructionSources?.length ||
        !Array.isArray(result.thread.environments) || result.thread.environments.length || result.model !== model) {
      throw unavailable();
    }
    signal.throwIfAborted();
    signal.removeEventListener('abort', abort);
    return await run(client, result.thread.id);
  } finally {
    signal.removeEventListener('abort', abort);
    if (client && !client.closed) {
      const closed = once(client, 'closed');
      client.close();
      await closed;
    }
    // This unique directory was created in the private runtime dir above.
    // No path component is derived from the caller's key, thread or message.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 })
      .catch(() => console.warn('临时会话目录未能清理，停止服务后请检查运行目录。'));
  }
}

export async function checkCodex(root, binary) {
  return isolated({ root, binary, baseUrl: 'http://127.0.0.1:9/v1', model: 'gpt-5.4',
    key: 'inactive-self-check', signal: AbortSignal.timeout(30_000) }, async client => client.version);
}

export async function runCodex(job, update) {
  return isolated(job, async (client, threadId) => {
    const { signal, context, text, model } = job;
    let turnId, done = false, stopTimer;
    let finish;
    const result = new Promise(resolve => { finish = resolve; });
    const complete = status => {
      if (done) return;
      done = true;
      finish(status);
    };
    const stop = () => {
      if (done) return;
      if (turnId) {
        void client.call('turn/interrupt', { threadId, turnId }).catch(() => client.close());
        stopTimer = setTimeout(() => client.close(), 2000);
        stopTimer.unref();
      } else client.close();
    };
    signal.addEventListener('abort', stop, { once: true });
    try {
      signal.throwIfAborted();
      if (context.length) {
        await client.call('thread/inject_items', { threadId, items: context.flatMap(row => [input(row.prompt), output(row.answer)]) });
      }
      signal.throwIfAborted();
      const messages = new Map();
      let size = 0;
      function append(id, value, delta) {
        if (typeof value !== 'string' || !id || done) return;
        const before = messages.get(id) || '';
        const after = delta ? before + value : value;
        size += after.length - before.length;
        if (size > 80_000 || messages.size >= 128) {
          complete('too_long');
          client.close();
          return;
        }
        messages.set(id, after);
        update([...messages.values()].join('\n\n'));
      }
      client.once('closed', () => complete('failed'));
      client.on('notification', (method, event) => {
        if (done || threadId !== event.threadId) return;
        const eventTurnId = event.turnId || event.turn?.id;
        if (turnId && eventTurnId && eventTurnId !== turnId) return;
        if (method === 'turn/started') turnId = event.turn.id;
        if (method === 'item/agentMessage/delta') append(event.itemId, event.delta, true);
        if (method === 'item/completed' && event.item?.type === 'agentMessage') append(event.item.id, event.item.text);
        if (method === 'turn/completed') {
          for (const item of event.turn.items || []) if (item.type === 'agentMessage') append(item.id, item.text);
          const status = event.turn.status;
          if (status === 'failed') return complete(failure(event.turn.error?.codexErrorInfo));
          complete(status === 'completed' && !size ? 'empty' : status);
        }
      });
      const { turn } = await client.call('turn/start', {
        threadId, input: [{ type: 'text', text, text_elements: [] }], model, environments: [], runtimeWorkspaceRoots: [],
        approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false },
      });
      turnId = turn.id;
      return await result;
    } finally {
      clearTimeout(stopTimer);
      signal.removeEventListener('abort', stop);
    }
  });
}

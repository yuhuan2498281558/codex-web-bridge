import { execFile } from 'node:child_process';
import { open } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { Codex, resolveCodex } from './rpc.mjs';
import { bad } from './http.mjs';
import { projectDownload } from './files.mjs';
import { cleanPath, contains, directory, makeCatalog, publicCatalog, samePath, writableDirectory } from './workspaces.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const clipped = (value, length) => typeof value === 'string' ? value.slice(0, length) : '';
const sources = ['cli', 'vscode', 'exec', 'appServer', 'unknown'];
const metadata = (thread, archived = false) => ({
  id: thread.id,
  title: clipped(thread.name || thread.preview, 140) || '新对话',
  updatedAt: thread.updatedAt,
  isFork: Boolean(thread.forkedFromId),
  projectId: thread.projectId,
  model: thread.model,
  modelProvider: thread.modelProvider,
  reasoningEffort: thread.reasoningEffort,
  cwd: thread.cwd,
  archived,
});
const occupied = () => bad(409,
  '桌面正在使用原对话，消息未发送。',
  'thread_busy');

function withoutEnd(turn) {
  return turn.status === 'inProgress' ||
    (turn.status === 'interrupted' && turn.completedAt == null && turn.durationMs == null);
}

async function inspectLocalWriter(home, threadId) {
  if (typeof home !== 'string' || !isAbsolute(home) || !uuid.test(threadId)) return false;
  const lock = join(home, 'thread-writer-locks', threadId + '.lock');
  if (process.platform === 'win32') {
    // Codex leaves the empty file behind. Windows denies a read of the
    // locked byte range only while a writer holds it. Never take a lock or
    // change the file. This is a UI hint, thread/resume remains authoritative.
    const file = await open(lock, 'r').catch(() => null);
    if (!file) return false;
    try {
      await file.read(Buffer.alloc(1), 0, 1, 0);
      return false;
    } catch (error) {
      return error.code === 'EBUSY';
    } finally { await file.close().catch(() => {}); }
  }
  if (process.platform !== 'darwin') return false;
  // Observe the owning process without opening, modifying, or acquiring the lock.
  return new Promise(resolve => {
    execFile('/usr/sbin/lsof', ['-w', '-nP', '-F', 'pc', lock],
      { timeout: 1000, maxBuffer: 16384 }, (error, stdout) => {
        resolve(!error && /^ccodex(?:[-_][^\r\n]*)?$/im.test(stdout));
      });
  });
}

function display(item, phone) {
  if (item.type === 'agentMessage') return { id: item.id, role: 'assistant', text: clipped(item.text, 40000),
    ...(item.phase === 'commentary' && { commentary: true }), ...(item.outputs && { outputs:item.outputs }) };
  if (item.type === 'userMessage') {
    const attached=phone?.attachmentMessage?.(item.content);
    if (attached) return {id:item.id,role:'user',...attached};
    return { id: item.id, role: 'user', text: item.content.map(part =>
      part.type === 'text' ? part.text : '［附件或其他输入］').join('\n').slice(0, 16000) };
  }
  if (item.type === 'fileChange') {
    const files = (item.changes || []).map(change => clipped(basename(change.path || ''), 90)).filter(Boolean);
    return { id: item.id, role: 'activity', kind: 'file', text: files.length ? '文件变更 · ' + files.slice(0, 5).join('、')
      + (files.length > 5 ? ' 等 ' + files.length + ' 个文件' : '') : '正在处理文件' };
  }
  if (item.type === 'commandExecution') {
    const status = item.status === 'inProgress' ? '运行中' : item.exitCode === 0 ? '已完成'
      : Number.isInteger(item.exitCode) ? '退出码 ' + item.exitCode : '已结束';
    return { id: item.id, role: 'activity', kind: 'command', text: '本机命令 · ' + status,
      ...(item.status === 'inProgress' ? { running: true } :
        item.status === 'failed' || (Number.isInteger(item.exitCode) && item.exitCode !== 0) ? { failed: true } : {}) };
  }
}

const modelEfforts = model => [...new Set((model.supportedReasoningEfforts || [])
  .map(item => item.reasoningEffort).filter(value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value)))];

export function makeAgent(env, { connect, workspaces = [env.BRIDGE_WORKSPACE], phone } = {}) {
  const roots = [...new Set(workspaces.map(directory))];
  if (!roots.length || roots.includes(null)) throw new Error('请指定存在的本地项目目录。');
  const fallback = roots[0];
  if (!['read-only', 'workspace-write'].includes(env.BRIDGE_SANDBOX || 'read-only')) {
    throw new Error('Unsupported BRIDGE_SANDBOX');
  }
  const all = env.BRIDGE_MODE === 'all';
  const writable = env.BRIDGE_SANDBOX === 'workspace-write';
  if (!['all', 'workspace'].includes(env.BRIDGE_MODE || 'workspace')) throw new Error('Unsupported BRIDGE_MODE');
  const selected = path => roots.some(root => samePath(path, root));
  const canWrite = cwd => writable && selected(cwd) && writableDirectory(cwd);
  if (writable && roots.some(root => !canWrite(root))) throw new Error('该目录范围过大或包含受保护的位置，请选用具体项目目录。');
  const downloads = env.BRIDGE_FILE_DOWNLOADS === '1' && process.platform === 'darwin';
  const binary = connect ? null : resolveCodex(env.BRIDGE_CODEX);
  const create = (cwd = fallback) => connect ? connect(cwd) : new Codex(binary, cwd);
  const scope = { sourceKinds: sources, ...(!all && { cwd: roots.length === 1 ? fallback : roots }), currentAccountOnly: true };
  let reader, readerReady, job;
  const cache = new Map();
  const models = new Map();
  const writerChecks = new Map();
  let catalog, loading, expires = 0;

  async function read(method, params) {
    if (!reader) {
      const instance = reader = create();
      instance.on('closed', () => {
        if (reader === instance) { reader = undefined; readerReady = undefined; }
      });
      readerReady = reader.initialize().catch(error => { instance.close(); throw error; });
    }
    const instance = await readerReady;
    return instance.call(method, params);
  }

  function hasLocalWriter(id) {
    const previous = writerChecks.get(id);
    if (previous && previous.until > Date.now()) return previous.pending;
    if (writerChecks.size >= 32) writerChecks.delete(writerChecks.keys().next().value);
    const pending = inspectLocalWriter(reader?.codexHome, id);
    writerChecks.set(id, { pending, until: Date.now() + 1500 });
    return pending;
  }

  const allowed = thread => Boolean(thread && uuid.test(thread.id) && !thread.ephemeral &&
    !thread.parentThreadId && !thread.attachedToThreadId && (all || selected(thread.cwd)));

  async function pages(method, params) {
    let cursor;
    const results = [], seen = new Set();
    do {
      const page = await read(method, { ...params, limit: 100, cursor });
      results.push(...page.data);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw bad(502, '本机 Codex 返回了重复的分页位置，请刷新。');
      seen.add(cursor);
    } while (cursor);
    return results;
  }

  async function workspaceCatalog() {
    if (catalog && Date.now() < expires) return catalog;
    if (!loading) {
      const scans = [false, true].map(archived => pages('thread/list', {
        ...scope, archived, sortKey: 'updated_at', useStateDbOnly: true,
      }).then(list => list.filter(allowed).map(thread => metadata(thread, archived))));
      const projects = all ? pages('project/list', {}).catch(error => {
        if (error.rpcCode === -32601) return [];
        throw error;
      }) : [];
      loading = Promise.all([projects, ...scans])
        .then(([projects, active, archived]) => {
          catalog = makeCatalog(projects, active, archived, fallback, canWrite, roots);
          expires = Date.now() + 10000;
          return catalog;
        }).finally(() => { loading = undefined; });
    }
    return loading;
  }

  async function permitted(id, allowRecent = false) {
    if (!uuid.test(id)) throw bad(404, '找不到这条对话');
    const recent = cache.get(id);
    if (allowRecent && recent?.meta && recent.phase === 'running') return recent.meta;
    // v0.164 silently ignores includedThreadIds. A different returned ID
    // means we must page through the original scoped query, never thread/read
    // an unchecked UUID. Keep the fast indexed path on newer hosts.
    for (const archived of [false, true]) {
      const params = { ...scope, includedThreadIds: [id], useStateDbOnly: true, archived };
      let page = await read('thread/list', { ...params, limit: 1 });
      const seen = new Set();
      while (true) {
        const thread = page.data.find(t => t.id === id);
        if (allowed(thread)) return metadata(thread, archived);
        const cursor = page.nextCursor;
        if (!cursor || seen.has(cursor)) break;
        seen.add(cursor);
        page = await read('thread/list', { ...params, limit: 100, cursor });
      }
    }
    if (allowRecent && recent?.meta && Date.now() - recent.created < 10000) return recent.meta;
    throw bad(404, '找不到这条对话，或它不属于当前账号');
  }

  function present(thread, index) {
    const group = index.groupFor(thread);
    const folder = cleanPath(thread.cwd) && index.getFolder(thread.cwd);
    const { id, title, updatedAt, isFork, archived, model } = thread;
    const label=phone ? title.split('<codex_web_attachments>')[0].trimEnd() || '新对话' : title;
    return { id, title:label, updatedAt, isFork, archived, model, project: group?.id, projectName: group?.name,
      workspace: folder?.label, ready: Boolean(folder?.real && (all || selected(folder.real))), write: Boolean(folder?.write),
      download: downloads && writableDirectory(folder?.real) };
  }

  async function modelCatalog(provider) {
    const key = provider || '';
    const entry = models.get(key);
    if (entry && entry.until > Date.now()) return entry.pending;
    if (models.size >= 32) models.delete(models.keys().next().value);
    const pending = pages('model/list', { modelProvider: provider || undefined, includeHidden: false })
      .then(data => [...new Map(data.filter(m => !m.hidden && typeof m.model === 'string' &&
        m.model.length > 0 && m.model.length <= 160).map(m => [m.model, m])).values()])
      .catch(error => { if (models.get(key)?.pending === pending) models.delete(key); throw error; });
    models.set(key, { pending, until: Date.now() + 30000 });
    return pending;
  }

  async function projectModel(cwd) {
    const { config } = await read('config/read', { cwd, includeLayers: false });
    return { model: config.model, modelProvider: config.model_provider, reasoningEffort: config.model_reasoning_effort };
  }

  async function modelPicker(route) {
    const context = route.id ? await permitted(route.id, true)
      : await projectModel((await chooseWorkspace(undefined, route)).cwd);
    const list = await modelCatalog(context.modelProvider);
    return { current: context.model || list.find(m => m.isDefault)?.model || null, effort: context.reasoningEffort,
      models: list.map(m => ({ id: m.model, label: clipped(m.displayName, 160) || m.model,
        efforts: modelEfforts(m), defaultEffort: m.defaultReasoningEffort,
        ...(phone && m.inputModalities?.length && {images:m.inputModalities.includes('image')}) })) };
  }

  async function readVisibleProgress(threadId, latest) {
    if (!latest?.id) return;
    try {
      const saved = await read('thread/items/list', {
        threadId, turnId: latest.id, limit: 55, sortDirection: 'desc',
        deferImages: true, deferOutput: { commandExecution: true, mcpToolCall: true },
      });
      // Only project items meant for the web chat. Reasoning, raw commands, tool arguments and outputs stay local.
      const items = saved.data.reverse().map(entry => display(entry.item,phone)).filter(Boolean);
      const ids = new Set(items.map(item => item.id));
      if (items.length) latest.messages = [...latest.messages.filter(item => !ids.has(item.id)), ...items];
    } catch {
      // Older app servers can still provide the ordinary turn summary.
    }
  }

  async function chooseWorkspace(id, options) {
    const index = await workspaceCatalog();
    if (id) {
      const thread = await permitted(id);
      if (thread.archived && options.restore !== true && options.fork !== true) {
        throw bad(409, '这条对话已归档。可先恢复归档后继续。', 'archived');
      }
      const normalized = directory(thread.cwd);
      if (!normalized || (!all && !selected(normalized)) || !samePath(normalized, index.getFolder(thread.cwd)?.real)) {
        throw bad(409, '原工作目录已不可用，目前只能查看这条对话。', 'workspace_missing');
      }
      const group = index.groupFor(thread);
      const root = group?.roots.filter(folder => folder.write && contains(folder.real, normalized))
        .sort((a, b) => b.real.length - a.real.length)[0];
      return { cwd: normalized, root: root?.real || normalized, thread, write: canWrite(normalized) };
    }
    const group = options.project == null ? index.defaultGroup : index.groups.get(options.project);
    if (!group) throw bad(400, '请选择已经在本机登记的项目或目录');
    const folder = options.root ? group.roots.find(root => root.id === options.root)
      : group.roots.find(root => root.id === index.defaultFolder.id && group === index.defaultGroup)
        || group.roots.find(root => root.real);
    const normalized = directory(folder?.path);
    if (!folder || !normalized || (!all && !selected(normalized)) || !samePath(normalized, folder.real)) {
      throw bad(409, '项目目录已不可用，请刷新后选择其他目录');
    }
    return { cwd: normalized, root: normalized, projectId: group.projectId,
      write: canWrite(normalized) };
  }

  function live(item, record) {
    const shown = display(item,phone);
    if (shown) {
      if (shown.role === 'user') record.messages.delete('pending-user');
      if (record.messages.has(shown.id) || record.messages.size < 120) record.messages.set(shown.id, shown);
    }
  }

  function closeJob(record) {
    clearTimeout(record.timer);
    record.phase = 'closing';
    record.finishedAt = Date.now();
    setTimeout(() => record.connection.close(), 600).unref();
  }

  async function send(id, options, grant) {
    const text = options?.text, fork = options?.fork === true;
    if (typeof text !== 'string' || !text.trim() || text.length > 12000) {
      throw bad(400, '请输入 1 到 12000 个字符');
    }
    if (options.model != null && (typeof options.model !== 'string' || options.model.length > 160)) {
      throw bad(400, '请选择列表中的模型', 'model_unavailable');
    }
    if (options.effort != null && (!options.model || typeof options.effort !== 'string')) {
      throw bad(400, '请选择模型支持的思考强度', 'model_unavailable');
    }
    if (fork && !id) throw bad(400, '请先选择要接续的对话');
    if (job) throw bad(409, '已有一轮网页对话在运行或收尾，请稍后再试', 'bridge_busy');
    const record = job = { id, owner: grant?.signal, phase: 'starting', messages: new Map(), created: Date.now() };
    record.messages.set('pending-user', { id: 'pending-user', role: 'user', text,
      ...(grant && options.attachments && {files:options.attachments.map(file=>file.name)}) });
    try {
      const target = await chooseWorkspace(id, options);
      const { cwd, root } = target;
      if (grant) phone.check(grant, target);
      if (grant?.create) target.write=grant.access==='workspace-write';
      const saved = grant && id && !fork && await phone.beforeResume(grant, target, read, reader.codexHome);
      let selection, effort;
      if (options.model) {
        const context = target.thread || await projectModel(cwd);
        selection = (await modelCatalog(context.modelProvider)).find(m => m.model === options.model);
        if (!selection) throw bad(400, '所选模型已不可用，请从当前列表中选择', 'model_unavailable');
        const efforts = modelEfforts(selection);
        if (options.effort != null) {
          if (!efforts.includes(options.effort)) throw bad(400, '当前模型不支持这个思考强度', 'model_unavailable');
          effort = options.effort;
        } else if (context.reasoningEffort && !efforts.includes(context.reasoningEffort)) {
          effort = selection.defaultReasoningEffort;
        }
      }
      const model = selection?.model || target.thread?.model || undefined;
      if (grant && options.attachments?.some(file=>file.image)) {
        const context=target.thread || await projectModel(cwd);
        const active=selection || (await modelCatalog(context.modelProvider)).find(m=>m.model===context.model);
        if (active?.inputModalities?.length && !active.inputModalities.includes('image'))
          throw bad(400,'当前模型不支持图片，请切换模型或移除图片。','model_unavailable');
      }
      const config = { cwd, runtimeWorkspaceRoots: [root], approvalPolicy: 'never',
        config: { 'sandbox_workspace_write.network_access': false,
          'sandbox_workspace_write.exclude_slash_tmp': true, 'sandbox_workspace_write.exclude_tmpdir_env_var': true },
        sandbox: target.write ? 'workspace-write' : 'read-only', model,
        modelProvider: selection ? target.thread?.modelProvider || undefined : undefined };
      const sandboxPolicy = target.write
        ? { type: 'workspaceWrite', networkAccess: false, writableRoots: [root],
            excludeSlashTmp: true, excludeTmpdirEnvVar: true }
        : { type: 'readOnly', networkAccess: false };
      let lastTurnId;
      if (fork) {
        let cursor;
        do {
          const page = await read('thread/turns/list', {
            threadId: id, limit: 40, cursor, sortDirection: 'desc', itemsView: 'notLoaded',
          });
          lastTurnId = page.data.find(turn => turn.status === 'completed')?.id;
          cursor = page.nextCursor;
        } while (!lastTurnId && cursor);
        if (!lastTurnId) throw bad(409, '原对话还没有已完成的一轮。请等桌面完成后再试。');
        record.id = undefined;
      }
      const connection = record.connection = create(cwd);
      connection.on('closed', () => {
        writerChecks.delete(record.id);
        if (job === record) job = undefined;
        clearTimeout(record.timer);
        if (record.phase === 'running') {
          record.status = 'failed';
          record.error = '本机 Codex 连接中断';
          record.phase = 'closing';
          record.finishedAt = Date.now();
        }
      });
      connection.on('notification', (method, data) => {
        if (!record.id || data.threadId !== record.id || record.phase === 'closing') return;
        if (method === 'turn/started') { record.turnId = data.turn.id; return; }
        const eventTurn = data.turnId || data.turn?.id;
        if (record.turnId && eventTurn && eventTurn !== record.turnId) return;
        if (method === 'item/started' || method === 'item/completed') live(data.item, record);
        if (method === 'item/agentMessage/delta') {
          const item = record.messages.get(data.itemId);
          // Already-published snapshots retain their original text for delta comparison.
          if (item) record.messages.set(data.itemId, { ...item, text: clipped(item.text + data.delta, 40000) });
          else if (record.messages.size < 120) {
            record.messages.set(data.itemId, { id: data.itemId, role: 'assistant', text: clipped(data.delta, 40000) });
          }
        }
        if (method === 'turn/completed') {
          record.turnId = data.turn.id;
          for (const item of data.turn.items || []) live(item, record);
          record.status = data.turn.status;
          if (data.turn.error) record.error = 'Codex 未能完成这一轮。可在本机查看详情。';
          closeJob(record);
        }
      });
      await connection.initialize();
      if (grant) phone.check(grant, target);
      if (target.thread?.archived && !fork) {
        await connection.call('thread/unarchive', { threadId: id });
        expires = 0;
      }
      const opened = await (fork
        ? connection.call('thread/fork', { ...config, threadId: id, lastTurnId, excludeTurns: true })
        : id ? connection.call('thread/resume', { ...(!grant && config), threadId: id, excludeTurns: true })
          : connection.call('thread/start', { ...config, projectId: target.projectId }));
      const { thread } = opened;
      if (!allowed(thread) || !samePath(directory(thread.cwd), cwd) ||
          (id && (fork ? id === thread.id || thread.forkedFromId !== id : id !== thread.id))) {
        throw bad(409, '无法在共享目录中打开这条对话');
      }
      if (thread.status?.type === 'active' || thread.canAcceptDirectInput === false) throw occupied();
      if (grant) phone.check(grant, target);
      if (grant && id && !fork) {
        phone.checkResume(grant, target, saved, opened);
      } else if (opened.approvalPolicy !== 'never' || opened.sandbox?.type !== sandboxPolicy.type ||
          opened.sandbox.networkAccess !== false ||
          (target.write && opened.sandbox.writableRoots?.some(path => !samePath(path, root))) ||
          (grant?.create && (opened.runtimeWorkspaceRoots?.some(path=>!samePath(path,root)) ||
            (target.write && (!Array.isArray(opened.sandbox.writableRoots) || !opened.runtimeWorkspaceRoots?.length ||
              opened.sandbox.excludeTmpdirEnvVar!==true || opened.sandbox.excludeSlashTmp!==true))))) {
        throw bad(409, 'Codex 返回的权限与本机设置不一致，消息未发送。请检查本机沙箱配置。', 'sandbox_mismatch');
      }
      record.id = thread.id;
      record.meta = metadata({ ...thread, model: selection?.model || opened.model || thread.model });
      const input = grant && options.attachments ? await phone.prepareAttachments(record,text,options.attachments) :
        [{ type: 'text', text, text_elements: [] }];
      if (grant) phone.check(grant,target);
      record.phase = 'running';
      record.status = 'inProgress';
      if (cache.size >= 8) cache.delete(cache.keys().next().value);
      cache.set(record.id, record);
      const { turn } = await connection.call('turn/start', {
        threadId: record.id, input,
        ...((!grant || fork || grant.create) && { cwd, runtimeWorkspaceRoots: [root], sandboxPolicy, approvalPolicy: 'never' }),
        model: selection?.model, effort,
      });
      record.turnId = turn.id;
      if (record.phase === 'running') {
        record.timer = setTimeout(() => {
          record.status = 'failed';
          record.error = '运行时间超过桥接上限，请查看本机 Codex。';
          closeJob(record);
        }, 60 * 60 * 1000);
        record.timer.unref();
      }
      expires = 0;
      return { id: record.id, forked: fork, model: record.meta.model, turnId: record.turnId,
        ...(grant && (fork || grant.create) && { projectId: thread.projectId }), ...(grant && { sandbox: opened.sandbox.type }) };
    } catch (error) {
      if (record.id && cache.get(record.id) === record) cache.delete(record.id);
      if (record.connection) record.connection.close();
      else if (job === record) job = undefined;
      if (error.status) throw error;
      // Once turn/start has been submitted, this process could own the lock.
      // Never report an ambiguous outcome as an unsent desktop conflict.
      if (record.phase !== 'starting') throw bad(502, '未确认发送结果。请先检查对话记录，避免重复发送。', 'send_uncertain');
      if (id && !fork && (/writer lock|thread.*(?:locked|in use|already open|owned)|(?:active|another) writer|another codex process/i.test(error.message) ||
          await hasLocalWriter(id))) throw occupied();
      if (options.model && /model/i.test(error.message)) {
        throw bad(400, '本机 Codex 未能使用此模型，请换一个模型后重试', 'model_unavailable');
      }
      if (fork) throw bad(502, '未能在副本中接续。待桌面释放原对话后，可重新发送。');
      if (grant?.create) throw bad(409, '未能在此项目新建对话，请检查目录和模型。');
      if (grant) throw bad(409, '电脑未能打开原对话，消息尚未发出。', 'resume_unavailable');
      throw bad(502, 'Codex 未能接续。请查看本机 Codex 的登录和对话状态。');
    }
  }

  return {
    close() { phone?.reset(); reader?.close(); job?.connection?.close(); },
    async request(route, data) {
      if (phone && route.action==='output') {
        if (!route.signal || route.signal.aborted) throw bad(403,'需要已配对的设备。');
        return phone.outputs.read(await permitted(route.id),data.key);
      }
      // Only the dedicated phone process supplies this capability. The normal
      // local bridge never accepts a sandbox choice or control grant from HTTP.
      if (phone && !['status', 'projects', 'list', 'history', 'models'].includes(route.action)) {
        return phone.control(route, data, { chooseWorkspace, read, hasLocalWriter, job, send,
          currentJob: () => job, home: () => reader?.codexHome });
      }
      if (route.action === 'status') {
        await read('thread/list', { ...scope, limit: 1, useStateDbOnly: true });
        return { online: true, workspace: all ? '本机项目' : basename(fallback), readOnly: !writable,
          platform: { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[process.platform] || '本机',
          version: reader?.version, runningThread: job?.phase === 'running' ? job.id : null };
      }
      if (route.action === 'projects') {
        if (route.fresh) expires = 0;
        const index=await workspaceCatalog();
        const result=publicCatalog(index);
        if (phone) for (const project of result.projects) {
          const roots=index.groups.get(project.id).roots;
          project.roots.forEach((folder,i)=>{folder.canCreateWritable=writableDirectory(roots[i].real);});
        }
        return result;
      }
      if (route.action === 'models') return modelPicker(route);
      if (route.action === 'list') {
        const index = await workspaceCatalog();
        const query = (route.search || '').toLocaleLowerCase();
        const pool = [...(route.archived ? index.archived : index.active)];
        if (!route.archived && job?.meta && !pool.some(thread => thread.id === job.id)) pool.unshift(job.meta);
        const found = pool.map(thread => present(thread, index)).filter(thread =>
          (!route.project || route.project === thread.project) && (!query ||
          [thread.title, thread.projectName, thread.workspace].some(value => value?.toLocaleLowerCase().includes(query))));
        const start = Number(route.cursor || 0);
        if (!Number.isSafeInteger(start) || start < 0) throw bad(400, '分页位置无效');
        return { threads: found.slice(start, start + 35), total: found.length,
          cursor: start + 35 < found.length ? String(start + 35) : null };
      }
      if (route.action === 'history') {
        const compact = route.compact === true;
        const active = compact && job?.id === route.id && job.phase === 'running' && job.turnId && job.meta;
        if (active) {
          return { turns: [{ id: job.turnId, status: 'inProgress', messages: [...job.messages.values()] }],
            running: true, desktopRunning: false, desktopAttached: false };
        }
        const metadata = await permitted(route.id, !route.cursor);
        const thread = present(metadata, await workspaceCatalog());
        const record = !route.cursor && cache.get(route.id);
        let page;
        try {
          page = await read('thread/turns/list', { threadId: route.id, cursor: route.cursor,
            limit: compact ? 2 : 20, sortDirection: 'desc', itemsView: 'summary', deferImages: true });
        } catch (error) {
          if (!record || route.cursor || record.status !== 'inProgress') throw error;
          page = { data: [], nextCursor: null };
        }
        if (phone && !compact) phone.outputs.index(metadata,page.data);
        // The independent reader may infer "interrupted" for another process's unfinished turn.
        const turns = page.data.reverse().map(turn => ({
          id: turn.id, status: withoutEnd(turn) ? 'awaitingStatus' : turn.status,
          messages: turn.items.map(item=>display(item,phone)).filter(Boolean),
        }));
        const running = Boolean(!route.cursor && job?.id === route.id &&
          job.phase === 'running' && job.turnId);
        if (compact && !running) await readVisibleProgress(route.id, turns.at(-1));
        if (record) {
          const index = turns.findIndex(turn => turn.id === record.turnId);
          const pendingWrite = record.phase === 'running' || Date.now() - record.finishedAt < 15000;
          if ((index === -1 && pendingWrite) || (index !== -1 &&
            (record.phase === 'running' || turns[index].status === 'awaitingStatus'))) {
            const merged = new Map((turns[index]?.messages || []).map(item => [item.id, item]));
            for (const item of record.messages.values()) {
              if (item.id === 'pending-user' && [...merged.values()].some(message =>
                message.role === 'user' && message.text === item.text)) continue;
              const durable = merged.get(item.id);
              if (!durable || item.role === 'activity' || item.text.length >= durable.text.length) merged.set(item.id, item);
            }
            const snapshot = { id: record.turnId || 'pending-turn', status: record.status,
              messages: [...merged.values()], error: record.error };
            if (index === -1) turns.push(snapshot);
            else turns[index] = snapshot;
          } else if (index !== -1 && record.error) turns[index].error = record.error;
        }
        const latest = turns.at(-1);
        const desktopAttached = Boolean(!route.cursor && !thread.archived && job?.id !== route.id &&
          await hasLocalWriter(route.id));
        const desktopRunning = latest?.status === 'awaitingStatus' &&
          (desktopAttached || (!running && page.data.at(-1)?.status === 'inProgress'));
        if (desktopRunning) latest.status = 'inProgress';
        if (compact) return { turns, running, desktopRunning, desktopAttached };
        return { thread, turns, cursor: page.nextCursor, running, desktopRunning, desktopAttached };
      }
      if (route.action === 'download') {
        if (!downloads) throw bad(403, '此桥接未启用文件下载。');
        const thread = await permitted(route.id, true);
        const cwd = directory(thread.cwd);
        if (!writableDirectory(cwd)) throw bad(403, '此对话没有可供下载的项目目录。');
        const group = (await workspaceCatalog()).groupFor(thread);
        const root = group?.roots.map(folder => folder.real)
          .filter(path => writableDirectory(path) && contains(path, cwd)).sort((a, b) => b.length - a.length)[0] || cwd;
        return projectDownload(root, cwd, data?.path);
      }
      if (route.action === 'send') return send(route.id, data);
      if (route.action === 'stop') {
        if (!job || job.id !== route.id || !job.turnId || job.phase !== 'running' ||
            (data?.turnId && data.turnId !== job.turnId)) {
          throw bad(409, '没有可以从网页停止的运行');
        }
        await job.connection.call('turn/interrupt', { threadId: route.id, turnId: job.turnId });
        return { ok: true };
      }
      throw bad(404, '地址不存在');
    },
  };
}

import { randomUUID } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createReadStream } from 'node:fs';
import { createZstdDecompress } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { bad } from '../http.mjs';
import { contains, directory, samePath, stableKey, writableDirectory } from '../workspaces.mjs';
import { phoneOutputs } from './outputs.mjs';
import { prepareAttachments, attachmentMessage } from './attachments.mjs';

const mismatch = () => bad(409, '原对话权限无法核对，草稿已保留。可以在只读副本中继续。', 'sandbox_mismatch');
const denied = () => bad(403, '请重新确认要控制的这条对话。', 'grant_required');
const busy = () => bad(409, '电脑仍占用原对话，消息未发出。', 'thread_busy');
const maxBytes = 8 * 1024 * 1024;

// Codex sometimes keeps the old .jsonl name in thread/read after compression.
// Inspect only the account-scoped thread's own file, never a client path.
async function contextTail(home, thread) {
  const sessions = directory(join(home, 'sessions'));
  const path = await realpath(thread.path).catch(error => {
    if (error.code !== 'ENOENT' || !thread.path.endsWith('.jsonl')) throw error;
    return realpath(thread.path + '.zst');
  });
  const compressed = path.endsWith('.zst');
  if (!sessions || !contains(sessions, path) ||
      !basename(path).endsWith(thread.id + (compressed ? '.jsonl.zst' : '.jsonl'))) throw mismatch();
  if (compressed) {
    const chunks = [];
    let length = 0, total = 0;
    await pipeline(createReadStream(path), createZstdDecompress({chunkSize: 128 * 1024}), async source => {
      for await (const chunk of source) {
        total += chunk.length;
        if (total > 512 * 1024 * 1024) throw mismatch();
        chunks.push(chunk);
        length += chunk.length;
        while (length - chunks[0].length >= maxBytes) length -= chunks.shift().length;
      }
    });
    return Buffer.concat(chunks).subarray(-maxBytes);
  }
  const file = await open(path, 'r');
  try {
    const {size} = await file.stat();
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    const {bytesRead} = await file.read(buffer, 0, buffer.length, start);
    if (bytesRead !== buffer.length) throw mismatch();
    return buffer;
  } finally { await file.close(); }
}

export async function savedPolicy(home, thread, cwd) {
  try {
    const tail = await contextTail(home, thread);
    const row = tail.toString('utf8').split('\n')
      .findLast(line => /^\{.{0,180}"type"\s*:\s*"turn_context"/.test(line));
    const { type, payload } = JSON.parse(row);
    if (type !== 'turn_context' || !samePath(payload.cwd, cwd) ||
        !['never','untrusted','on-request'].includes(payload.approval_policy) ||
        !['read-only','workspace-write','danger-full-access'].includes(payload.sandbox_policy?.type) ||
        (payload.sandbox_policy.type === 'danger-full-access' && payload.permission_profile?.type !== 'disabled')) throw mismatch();
    return { sandbox: payload.sandbox_policy, approval: payload.approval_policy, reviewer: payload.approvals_reviewer,
      turnId: payload.turn_id, profile: payload.permission_profile?.type };
  } catch { throw mismatch(); }
}

export function verifyPolicy(saved, opened, cwd, allowFull = false) {
  const current = opened.sandbox, previous = saved.sandbox;
  if (!samePath(opened.cwd, cwd) || !current) throw mismatch();
  if (previous.type === 'danger-full-access') {
    // Never request this mode. Only accept it when saved and natively restored
    // on the explicitly confirmed thread. A more restrictive native sandbox
    // stays in force. Never override it to reproduce a historical permission.
    if (!allowFull || saved.profile !== 'disabled') throw mismatch();
    if (current.type === 'readOnly' && current.networkAccess === false) return;
    if (current.type === 'workspaceWrite' && current.networkAccess === false && writableDirectory(cwd) &&
        current.writableRoots?.every(root => samePath(root, cwd)) &&
        opened.runtimeWorkspaceRoots?.every(root => samePath(root, cwd))) return;
    if (current.type !== 'dangerFullAccess' || opened.approvalPolicy !== saved.approval ||
        opened.approvalsReviewer !== saved.reviewer) throw mismatch();
    return;
  }
  const writing = previous.type === 'workspace-write';
  if (!['workspace-write','read-only'].includes(previous.type) || opened.approvalPolicy !== saved.approval ||
      (saved.reviewer && opened.approvalsReviewer !== saved.reviewer) ||
      current?.type !== (writing ? 'workspaceWrite' : 'readOnly') ||
      current.networkAccess !== (previous.network_access ?? false)) throw mismatch();
  if (writing) {
    const roots = previous.writable_roots || [];
    if (!writableDirectory(cwd) || !Array.isArray(current.writableRoots) ||
        current.writableRoots.length !== roots.length ||
        current.writableRoots.some(path => !roots.some(old => samePath(old, path))) ||
        current.excludeSlashTmp !== (previous.exclude_slash_tmp ?? false) ||
        current.excludeTmpdirEnvVar !== (previous.exclude_tmpdir_env_var ?? false) ||
        opened.runtimeWorkspaceRoots?.some(path => !samePath(path, cwd) && !roots.some(old => samePath(old, path)))) throw mismatch();
  }
}


async function policyFor(target, read, home) {
  const threadId = target.thread.id;
  const {thread} = await read('thread/read', {threadId,includeTurns:false});
  if (thread.id !== threadId || !samePath(directory(thread.cwd), target.cwd)) throw mismatch();
  const policy = await savedPolicy(home,thread,target.cwd);
  const {data} = await read('thread/turns/list',{threadId,limit:1,sortDirection:'desc',itemsView:'notLoaded'});
  if (!policy.turnId || data[0]?.id !== policy.turnId) throw mismatch();
  return policy;
}

export function phoneControl({ pollMs = 1800 } = {}) {
  const outputs = phoneOutputs();
  let grant, changing = false, waiting, timer;
  function clearWaiting() {
    clearTimeout(timer);
    waiting = undefined;
  }
  function selected(id) {
    return grant && grant.id === id && !grant.signal.aborted && grant.until > Date.now() ? grant : null;
  }
  function check(value, target) {
    if (value?.create && !target.thread) {
      if (!changing || value.signal.aborted || value.project !== target.projectId || !samePath(value.cwd,target.cwd) ||
          (value.access==='workspace-write' && !writableDirectory(target.cwd))) throw denied();
      return;
    }
    if (!value || value !== selected(target.thread.id) || !samePath(value.cwd, target.cwd) ||
        value.project !== target.thread.projectId) throw denied();
  }
  function rememberNativeScope(value, receipt) {
    if (selected(value.id) !== value || value.access !== 'danger-full-access') return;
    if (receipt.sandbox === 'readOnly') value.access = 'read-only';
    if (receipt.sandbox === 'workspaceWrite') value.access = 'workspace-write';
  }
  function schedule(intent, io) {
    timer = setTimeout(async () => {
      if (waiting !== intent) return;
      if (selected(intent.id) !== intent.owner) { clearWaiting(); return; }
      if (changing) return schedule(intent, io);
      changing = true;
      try {
        if (await io.hasLocalWriter(intent.id) || io.currentJob?.()) return schedule(intent, io);
        if (waiting !== intent || selected(intent.id) !== intent.owner) return;
        intent.phase = 'sending';
        // send rechecks the account, project, queue and policy immediately before starting.
        const result = await io.send(intent.id, intent.options, intent.owner);
        rememberNativeScope(intent.owner, result);
        if (waiting === intent) {
          intent.phase = 'sent';
          intent.turnId = result.turnId;
          delete intent.options;
        }
      } catch (error) {
        if (waiting !== intent) return;
        if (error.code === 'thread_busy' || error.code === 'bridge_busy') {
          intent.phase = 'waiting';
          return schedule(intent, io);
        }
        // Unknown outcomes must never be retried automatically.
        intent.phase = 'failed';
        delete intent.options;
        intent.error = error.status ? error.message : '发送结果未知，请检查原对话。';
        intent.code = error.status ? error.code : 'send_uncertain';
      } finally { changing = false; }
    }, pollMs);
    timer.unref();
  }
  return {
    outputs,
    attachmentMessage,
    prepareAttachments,
    reset(signal) {
      if (!signal || grant?.signal === signal) { grant = null; clearWaiting(); }
      outputs.clear();
    },
    current(signal) { return !signal || grant?.signal === signal ? selected(grant?.id)?.id || null : null; },
    waitingThread(signal) { return waiting && (!signal || waiting.owner.signal === signal) && selected(waiting.id) === waiting.owner &&
      ['waiting','sending'].includes(waiting.phase) ? waiting.id : null; },
    detail(id, signal) {
      const own = selected(id);
      if (!own || (signal && own.signal !== signal)) return {};
      const task = waiting?.owner === own && waiting;
      return { access: own.access, ...(task && { delivery: { phase: task.phase, requestId: task.requestId,
        text: task.text, files: task.files, turnId: task.turnId, error: task.error, code: task.code } }) };
    },
    check,
    async beforeResume(value, target, read, home) {
      check(value, target);
      const threadId = target.thread.id;
      const queue = await read('thread/queue/list', { threadId, limit: 1 });
      if (queue.data.length) throw bad(409, '原对话已有桌面排队消息。请在电脑核对，或选择只读副本。','desktop_queue');
      const saved = await policyFor(target, read, home);
      if (value.access !== saved.sandbox.type) throw mismatch();
      return saved;
    },
    checkResume(value, target, saved, opened) {
      check(value, target);
      verifyPolicy(saved, opened, target.cwd, value.access === 'danger-full-access');
    },
    async control({action, id, signal, attachments}, data, io) {
      const {chooseWorkspace, read, hasLocalWriter, job, send} = io;
      if (!signal || signal.aborted || (!id && action!=='create')) throw denied();
      if (changing) throw bad(409, '上一项操作尚未完成，请稍后再试。');
      changing = true;
      try {
        if (action==='create') {
          if (id || !/^[pw]-[a-f0-9]{32}$/.test(data.project) || !/^[a-f0-9]{32}$/.test(data.root) ||
              data.confirm!==data.project+'/'+data.root || !['read-only','workspace-write'].includes(data.access)) throw denied();
          if (job || (waiting && selected(waiting.id) && ['waiting','sending'].includes(waiting.phase))) {
            throw bad(409,'请先完成正在运行或等待发送的消息。');
          }
          const {project,root,text,model,effort,access}=data;
          const target=await chooseWorkspace(undefined,{project,root});
          if (stableKey(target.cwd)!==root || signal.aborted) throw denied();
          if (access==='workspace-write' && !writableDirectory(target.cwd)) throw bad(403,'这个位置只支持只读对话，请选择具体的项目目录。');
          const intent={create:true,signal,access,cwd:target.cwd,project:target.projectId};
          const {projectId,...receipt}=await send(undefined,{project,root,text,model,effort,attachments},intent);
          if (signal.aborted) throw denied();
          clearWaiting();
          grant={id:receipt.id,signal,access,cwd:target.cwd,project:projectId,until:Date.now()+3600000};
          return {...receipt,access};
        }
        const prior = grant?.signal === signal ? selected(id) : null;
        if (action === 'release') {
          if (prior) { grant = null; clearWaiting(); }
          return {ok:true};
        }
        if (!prior && !['scope','select'].includes(action)) throw denied();
        if (action === 'cancel') {
          if (!waiting || waiting.owner !== prior || data.requestId !== waiting.requestId || waiting.phase !== 'waiting')
            throw bad(409, '消息已不在等待状态，请查看对话。');
          clearWaiting();
          return {ok:true};
        }
        const target = await chooseWorkspace(id, {});
        if (signal.aborted) throw denied();
        if (action === 'scope' || action === 'select') {
          const policy = await policyFor(target,read,io.home()).catch(() => null);
          const access = policy?.sandbox.type || 'copy-only';
          if (action === 'scope') return {access};
          if (signal.aborted || data.confirm !== id || data.access !== access) throw denied();
          if (job && job.owner && job.owner !== signal && !job.owner.aborted) {
            throw bad(409, '另一台设备正在运行任务，请在原设备操作或等本轮结束。', 'bridge_busy');
          }
          if (waiting?.phase === 'waiting' && selected(waiting.id)) {
            throw bad(409, '另一条对话仍在等待发送，请先取消等待。');
          }
          clearWaiting();
          grant = { id, cwd: target.cwd, project: target.thread.projectId, access, signal, until: Date.now() + 3600000 };
          return {ok:true,access};
        }
        check(prior, target);
        if (action === 'stop' || action === 'steer') {
          if (job?.id !== id || !job.turnId || job.turnId !== data.turnId || job.phase !== 'running') {
            throw bad(409, '仅能控制手机工作台启动且仍在运行的这一轮。');
          }
          if (action === 'stop') {
            await job.connection.call('turn/interrupt', { threadId: id, turnId: job.turnId });
            return { ok: true };
          }
        }
        const text = data.text;
        if (typeof text !== 'string' || !text.trim() || text.length > 12000) throw bad(400, '请输入 1 到 12000 个字符。');
        if (action === 'steer') {
          const input=attachments ? await prepareAttachments(job,text,attachments) : [{type:'text',text,text_elements:[]}];
          check(prior,target);
          await job.connection.call('turn/steer', { threadId: id, input,
            clientUserMessageId: randomUUID(), expectedTurnId: job.turnId });
          return { id, steered: true };
        }
        if (waiting?.phase === 'waiting') throw bad(409,'有消息在等待发送，请先取消等待。');
        const options = {text, model:data.model, effort:data.effort, attachments};
        if (action === 'fork') {
          if (data.confirm !== id) throw denied();
          const receipt = await send(id, {...options, fork:true}, prior);
          if (prior === selected(id)) {
            clearWaiting();
            grant = {...prior, id:receipt.id, project:receipt.projectId, access:'read-only'};
          }
          const {projectId,...result} = receipt;
          return result;
        }
        if (!['send','wait'].includes(action)) throw denied();
        if (prior.access === 'copy-only') throw mismatch();
        const attached = await hasLocalWriter(id);
        check(prior, target);
        if (action === 'wait') {
          if (data.confirm !== id) throw denied();
          clearWaiting();
          waiting = { owner: prior, id, phase:'waiting', requestId:data.requestId, text, files:attachments?.map(f=>f.name), options };
          schedule(waiting,io);
          return {id,waiting:true};
        }
        if (attached) throw busy();
        clearWaiting();
        const result = await send(id, options, prior);
        rememberNativeScope(prior, result);
        return result;
      } finally { changing = false; }
    },
  };
}

import { bad } from '../http.mjs';
import { isolationError, runCodex } from './codex.mjs';
import { requestFingerprint } from './history.mjs';

const message = {
  failed: 'Codex 未能完成本轮请求，请检查节点和模型状态。此轮不会自动重发。',
  empty: '上游没有返回可显示的文字。请先核对用量，再决定是否重试。',
  timeout: '已达到运行时间上限，本轮已中断。',
  too_long: '单次回复超过长度限制，已保留收到的内容。',
  quota: '当前 Key 额度不足或节点限流，请检查用量。',
  invalid_key: 'Key 已失效或无权使用当前模型，请重新登录。',
  context_limit: '对话已超过模型的上下文长度，请缩短消息或新建对话。',
  model_unavailable: '该节点暂时无法提供所选模型，请刷新列表并重新选择。',
  isolation: isolationError,
};
const requestId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

// Each key can have one running turn. This state is shared by all of its
// browser sessions and is never looked up by the supplied thread ID alone.
export function conversations({ history, root, binary, version, concurrency = 4, timeoutMs = 15 * 60_000, runner = runCodex }) {
  const jobs = new Map();
  let closing = false;

  async function execute(job, options) {
    const { owner, id, turnId, controller } = job;
    let checkpoint;
    const abort = reason => { if (!controller.signal.aborted) controller.abort(reason); };
    const timer = setTimeout(() => abort('timeout'), timeoutMs);
    const save = () => {
      checkpoint = undefined;
      try { history.save(owner, id, turnId, job.answer, 'inProgress'); }
      catch { abort('failed'); }
    };
    let outcome;
    try {
      const context = history.context(owner, id);
      outcome = await runner({ ...options, root, binary, context, signal: controller.signal }, value => {
        if (controller.signal.aborted) return;
        job.answer = value.replaceAll(options.key, '[已隐藏]');
        if (!checkpoint) checkpoint = setTimeout(save, 1000);
      });
    } catch (error) {
      outcome = error.reason === 'isolation' ? 'isolation' : 'failed';
    } finally {
      clearTimeout(timer);
      clearTimeout(checkpoint);
      if (controller.signal.aborted) outcome = controller.signal.reason;
      const state = ['interrupted', 'completed'].includes(outcome) ? outcome : 'failed';
      try {
        history.save(owner, id, turnId, job.answer, state, state === 'failed' ? message[outcome] || message.failed : null);
      } catch {
        console.error('无法保存会话，已停止接受新任务。请检查数据目录。');
        closing = true;
      }
      jobs.delete(owner);
    }
  }

  async function send(session, route, data) {
    if (closing) throw bad(503, '桥接正在维护，请稍后再试。');
    const { owner, provider, key } = session;
    if (typeof data?.requestId !== 'string' || !requestId.test(data.requestId) ||
        typeof data.text !== 'string' || !data.text.trim() || data.text.length > 12_000) {
      throw bad(400, '请填写 1 到 12000 个字符并从当前页面发送。');
    }
    if (data.text.includes(key)) throw bad(400, '请勿在对话中粘贴自己的登录 Key。');
    if (data.fork || data.effort != null || data.cwd || data.sandbox || data.approvalPolicy || data.owner || data.baseUrl) {
      throw bad(400, '该请求包含不支持的选项。');
    }
    const fingerprint = requestFingerprint(route.id, data);
    const prior = history.request(owner, data.requestId, fingerprint);
    if (prior) return prior;
    const original = route.id ? history.get(owner, route.id) : undefined;
    const model = data.model || original?.model || session.catalog.current;
    if (!session.catalog.models.some(m => m.id === model)) {
      throw bad(400, '当前 Key 已不能使用此模型，请重新选择。', 'model_unavailable');
    }
    if (jobs.has(owner)) throw bad(409, '这把 Key 还有一条对话在运行。', 'bridge_busy');
    if (jobs.size >= concurrency) throw bad(429, '本机任务已满，请稍后再试。', 'capacity');
    const result = history.open(owner, route.id, data, fingerprint, model);
    if (result.duplicate) return result;
    const job = { ...result, owner, answer: '', controller: new AbortController() };
    jobs.set(owner, job);
    job.finished = execute(job, { text: data.text, key, baseUrl: provider.baseUrl, model });
    return result;
  }

  async function request(session, route, data) {
    const { owner, provider } = session;
    const job = jobs.get(owner);
    switch (route.action) {
      case 'status':
        return { online: true, paired: true, keyMode: true, readOnly: true, platform: 'Codex', version,
          provider: provider.label, account: owner.slice(0, 8).toUpperCase(), runningThread: job?.id || null };
      case 'projects':
        return { ...history.counts(owner), projects: [], defaultProject: null, defaultRoot: null };
      case 'models': {
        const current = route.id && history.get(owner, route.id).model;
        return { ...session.catalog, current: current || session.catalog.current };
      }
      case 'list':
        return history.list(owner, route);
      case 'history': {
        const view = history.history(owner, route);
        const turn = view.turns.at(-1);
        if (job?.id === route.id && turn?.id === job.turnId && job.answer) {
          turn.messages[1] = { role: 'assistant', id: turn.id + '-a', text: job.answer };
        }
        return view;
      }
      case 'edit':
        if (typeof data?.title === 'string' && data.title.includes(session.key)) throw bad(400, '标题中不能包含登录 Key。');
        return history.edit(owner, route.id, data);
      case 'send':
        return send(session, route, data);
      case 'stop':
        history.get(owner, route.id);
        if (!job || job.id !== route.id || job.turnId !== data.turnId) throw bad(409, '当前轮次没有可停止的任务。');
        job.controller.abort('interrupted');
        await job.finished;
        return { ok: true };
      default:
        throw bad(404, '地址不存在。');
    }
  }

  return {
    request,
    async close() {
      closing = true;
      const pending = [...jobs.values()];
      for (const job of pending) job.controller.abort('interrupted');
      await Promise.allSettled(pending.map(job => job.finished));
    },
  };
}

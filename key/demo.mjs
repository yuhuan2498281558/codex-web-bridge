import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ownerFor, providersFrom } from './provider.mjs';

const examples = [
  ['整理接口重试策略', '帮我整理一下项目的接口重试策略，哪些情况能重试？',
    '建议先按**请求是否已被服务端接收**分类。查询请求可以自动重试，创建订单或发送消息时需要额外防止重复执行。\n\n' +
    '## 常见失败场景\n\n| 场景 | 处理方式 | 自动重试 | 等待时间 |\n| --- | --- | --- | --- |\n' +
    '| 建立连接失败 | 重新建立连接 | 最多 3 次 | 1、2、4 秒 |\n| 读取超时 | 先查询任务状态 | 有条件 | 2 秒 |\n' +
    '| 429 限流 | 遵循服务端提示 | 有条件 | Retry-After |\n| 401 登录失效 | 提示重新登录 | 否 | — |\n| 参数校验失败 | 修正输入 | 否 | — |\n\n' +
    '## 如何避免重复发送？\n\n1. 发送前生成一个唯一的请求编号。\n2. 网络断开时保留这个编号，再次提交时沿用它。\n3. 服务端找到同一编号的结果后，直接返回原会话。\n\n' +
    '这样即使手机从 Wi-Fi 切换到移动网络，也能找回已开始的那一轮。'],
  ['一条消息如何到达 Codex？', '用流程图说明正式站点如何经 VMR 连接我的电脑。', 'Windows 主动连接 VMR。浏览器只访问 HTTPS 域名，运行 Codex 的电脑无需开放公网入站端口。\n\n' +
    '```mermaid\nflowchart LR\n  A[浏览器] -->|HTTPS| B[VMR]\n  B -->|SSH 隧道| C[本机桥接]\n  C --> D[Codex]\n  D -->|用户 Key| E[所选节点]\n```\n\n' +
    '本机按节点和 Key 分开保存历史。你可以在另一台设备上用同一节点、同一把 Key 继续聊天。演示模式只连接本机模拟服务。'],
  ['复核周报统计口径', '如何避免周报的时间范围重叠？', '采用左闭右开的区间，例如 `[周一 00:00, 下周一 00:00)`。展示和查询使用同一时区。\n\n用 $t$ 表示记录时间，筛选条件为 $t_0 \\le t < t_1$。'],
  ['拆分消息列表组件', '怎么拆分消息列表？', '可以分为消息容器、单轮问答、运行状态和代码块四部分。先把只读渲染拆出，再处理滚动状态。'],
  ['移动端输入框适配', '手机上如何保持输入框可见？', '可以先用动态视口高度 `100dvh`，再用 `visualViewport` 核对键盘弹出后的高度。'],
  ['项目启动说明', '写一份简短的启动说明。', '解压后双击 `demo.cmd`，或在交付包目录里运行下面的命令。\n\n```sh\nnpm run demo\n```'],
  ['数据库索引设计', '怎样提高查询最近会话的速度？', '使用与筛选、排序相匹配的复合索引，然后用查询计划核对命中情况。'],
  ['规划版本回归测试', '给出一个最小的测试清单。', '新建、续写、停止、重新登录和历史隔离是优先测试的五条路径。'],
];
const second = [['演示 B 的独立记录', '这里能看到演示 A 的对话吗？', '只能看到演示 B 创建的记录。换回演示 A 后，可以继续那里的对话。']];

export function sampleHistory(history, owner, group) {
  const list = group === 'b' ? second : examples;
  for (const [title, text, answer] of list.slice().reverse()) {
    const { id, turnId } = history.open(owner, null, { text, requestId: randomUUID() }, randomUUID(), 'gpt-5.4');
    history.save(owner, id, turnId, answer, 'completed');
    history.edit(owner, id, { title });
  }
}

// A local-only provider for trying the real web → Codex path without an
// upstream account. It has no forwarding functionality or external network.
export async function demoProvider() {
  const keys = new Map(['a', 'b'].map(name => [name, randomBytes(24).toString('hex')]));
  const demo = createServer(async (request, response) => {
    if (![...keys.values()].some(key => request.headers.authorization === 'Bearer ' + key)) {
      response.writeHead(401);
      return response.end();
    }
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      return response.end(JSON.stringify({ data: [{ id: 'gpt-5.4' }, { id: 'gpt-5.4-mini' }] }));
    }
    if (request.method !== 'POST' || request.url !== '/v1/responses') {
      response.writeHead(404);
      return response.end();
    }
    request.resume();
    const id = 'msg_' + randomUUID(), rid = 'resp_' + randomUUID();
    const text = '这是一条**本地模拟回复**。你的消息已通过本机 Codex，未调用真实模型。\n\n可以刷新页面继续本轮，或退出后进入另一把演示 Key，检查两边的记录是否分开。';
    const base = { id: rid, object: 'response', created_at: Math.floor(Date.now() / 1000) };
    const item = { type: 'message', role: 'assistant', id, content: [] };
    let sequence = 0;
    function emit(type, data) {
      if (!response.destroyed) response.write('event: ' + type + '\ndata: ' +
        JSON.stringify({ type, ...data, sequence_number: sequence++ }) + '\n\n');
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    emit('response.created', { response: { ...base, status: 'in_progress', output: [] } });
    emit('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress' } });
    for (const delta of text.match(/[\s\S]{1,3}/gu)) {
      if (response.destroyed) return;
      emit('response.output_text.delta', { item_id: id, output_index: 0, content_index: 0, delta });
      await delay(95);
    }
    const completed = { ...item, status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
    emit('response.output_item.done', { output_index: 0, item: completed });
    emit('response.completed', { response: { ...base, output: [completed], status: 'completed' } });
    response.end();
  });
  demo.listen(0, '127.0.0.1');
  await once(demo, 'listening');
  const providers = providersFrom([{ id: 'preview', label: '本机演示节点', baseUrl: 'http://127.0.0.1:' + demo.address().port + '/v1' }], { allowLocal: true });
  return { demoKeys: keys, providers,
    seed(history, secret) {
      for (const [name, key] of keys) sampleHistory(history, ownerFor(secret, providers.get('preview'), key), name);
    },
    close() { demo.close(); demo.closeAllConnections(); },
  };
}

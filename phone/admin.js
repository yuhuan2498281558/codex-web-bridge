'use strict';
const el = name => document.getElementById(name);
let updating = false, state;
async function update(action = 'status') {
  if (updating) return;
  updating = true;
  try {
    const response = await fetch('/device', { method: 'POST', credentials: 'omit',
      headers: { 'Content-Type':'application/json', 'X-Codex-Phone':'1' },
      body: JSON.stringify({ action, fingerprint: state?.pending }) });
    const data = await response.json();
    if (!response.ok) throw Error(data.error);
    state = data;
    const { paired, pending, code, origin, seconds } = state;
    el('headline').textContent = paired ? '手机已配对' : pending ? '核对设备编号' : '配对手机';
    el('instruction').textContent = pending ? '确认下面的编号和手机显示的一致。' :
      paired ? '这台手机可以查看全部项目，控制你明确选择的对话。' : '在手机的常用浏览器中打开下面的地址。';
    el('origin').href = origin;
    el('origin').textContent = origin;
    el('digits').textContent = paired || pending || (code ? code.slice(0,4) + ' ' + code.slice(4) : '');
    el('detail').textContent = paired ? '解除配对会立即断开访问并取消等待发送的消息，已经启动的任务仍会继续。' :
      code ? '在手机输入此码。还剩 ' + seconds + ' 秒。' : pending ? '只允许你自己的手机。申请还剩 ' + seconds + ' 秒。' : '一次只能配对一个浏览器。配对码 5 分钟内有效。';
    el('primary').hidden = Boolean(paired || code);
    el('primary').textContent = pending ? '编号一致，允许配对' : '生成配对码';
    el('clear').hidden = !paired && !pending && !code;
    el('clear').textContent = paired ? '解除配对' : '取消配对';
    el('issue').textContent = '';
  } catch (e) { el('issue').textContent = e.message || '请确认桥接服务正在运行。'; }
  finally { updating = false; }
}
el('primary').onclick = () => update(state?.pending ? 'accept' : 'invite');
el('clear').onclick = () => {
  if (!state?.paired || confirm('解除这台手机的配对？')) void update('reset');
};
void update();
setInterval(() => { if (!document.hidden && !state?.paired) void update(); },1500);
document.addEventListener('visibilitychange', () => { if (!document.hidden) void update(); });

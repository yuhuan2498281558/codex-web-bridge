'use strict';
const el = name => document.getElementById(name);
const names = { phone: '手机浏览器', web: '电脑浏览器' };
const links = { online: '已连接本机', offline: '中转未连通', checking: '正在连接', mismatch: '入口不匹配' };
let state, slot = 'phone', revision = 0, busy = false, timer, copied;
let displayed, feedback;
function displayValue(data) {
  const button = el('copy-digits'), label = button.querySelector('span');
  const identifier = data?.paired || data?.pending;
  const value = identifier || data?.code;
  const valid = value && data.slot === slot && (identifier ? /^[A-F0-9]{8}$/ : /^[0-9]{8}$/).test(value) &&
    (data.paired || (data.inviting === slot && data.seconds > 0));
  button.disabled = !valid || data.link !== 'online';
  el('pair-value').hidden = !valid;
  if (!valid) {
    displayed = undefined;
    el('digits').textContent = '';
    clearTimeout(feedback);
    return;
  }
  const caption = identifier ? '复制编号' : '复制配对码';
  if (displayed?.value !== value || displayed.caption !== caption || displayed.slot !== slot) {
    clearTimeout(feedback);
    displayed = { value, caption, slot };
    el('digits').textContent = identifier ? value : value.slice(0,4) + ' ' + value.slice(4);
    label.textContent = caption;
  }
  displayed.until = data.paired ? Infinity : Date.now() + data.seconds * 1000;
}
el('copy-digits').onclick = async () => {
  const current = displayed, button = el('copy-digits');
  if (busy || !current || current.slot !== slot || button.disabled) return;
  if (Date.now() >= current.until) { displayValue(); void update(); return; }
  try {
    await navigator.clipboard.writeText(current.value);
    if (current !== displayed) return;
    const label = button.querySelector('span');
    clearTimeout(feedback);
    label.textContent = '已复制';
    feedback = setTimeout(() => { label.textContent = current.caption; }, 1700);
  } catch {
    if (current === displayed) el('issue').textContent = '复制失败，请手动选中上方内容并复制。';
  }
};
function render(data) {
  const { paired, pending, code, origin, seconds, link, inviting, pairings } = data;
  const other = inviting && inviting !== slot;
  const target = names[slot], online = link === 'online';
  el('relay').textContent = links[link] || '未连接';
  el('relay').dataset.state = link;
  el('origin').textContent = origin;
  if (online) el('origin').href = origin;
  else el('origin').removeAttribute('href');
  el('copy').disabled = !online;
  el('qr').classList.toggle('unavailable', !online);
  for (const id of Object.keys(names)) {
    const button = el(id);
    button.setAttribute('aria-pressed', String(id === slot));
    button.classList.toggle('paired', Boolean(pairings[id]));
    button.setAttribute('aria-label', names[id] + (pairings[id] ? '，已配对' : '，未配对'));
  }
  el('headline').textContent = paired ? target + '已配对' : pending ? '确认设备编号' :
    code ? '输入配对码' : '配对' + target;
  el('instruction').textContent = paired ? '在原浏览器中打开工作台即可继续。设备编号' :
    pending ? '请核对另一端显示的设备编号。只允许你信任的设备。' :
    code ? '在' + target + '打开工作台，输入下方 8 位数字。' :
    slot === 'phone' ? '使用手机相机扫码，在常用浏览器中打开工作台。' :
    '复制工作台地址，在另一台电脑的常用浏览器中打开。';
  displayValue(data);
  el('detail').textContent = paired ? '解除配对会断开该设备，已启动的任务继续运行。' :
    other ? '请先完成或取消' + names[inviting] + '的配对。' :
    code || pending ? '还剩 ' + Math.floor(seconds / 60) + ' 分 ' + String(seconds % 60).padStart(2,'0') + ' 秒' :
    '配对码 5 分钟内有效，需在本机确认。';
  el('primary').hidden = Boolean(paired || code || other);
  el('primary').disabled = !online;
  el('primary').textContent = pending ? '编号一致，允许配对' : '生成配对码';
  el('clear').hidden = !paired && !pending && !code;
  el('clear').textContent = paired ? '解除配对' : '取消配对';
  el('issue').textContent = link === 'mismatch' ? '公网入口指向其他电脑，请核对中转端口。' :
    link === 'offline' ? '请检查网络和 SSH 隧道，连接恢复后会自动更新。' : '';
}
async function update(action = 'status') {
  if (busy) return;
  clearTimeout(timer);
  const current = ++revision;
  const changing = action !== 'status';
  busy = changing;
  const target = slot;
  try {
    const response = await fetch('/device', {method:'POST', credentials:'omit', cache:'no-store',
      headers:{'Content-Type':'application/json','X-Codex-Phone':'1'},
      body:JSON.stringify({action, slot:target, fingerprint:action === 'reset' ? state?.paired : state?.pending})});
    const data = await response.json();
    if (current !== revision) return;
    if (!response.ok) throw Error(data.error);
    state = data;
    render(data);
  } catch (error) {
    if (current !== revision) return;
    el('issue').textContent = changing ? error.message : '与本机的连接已断开，请检查启动窗口。';
    if (!changing) {
      el('relay').textContent = '本机未连接';
      el('relay').dataset.state = 'offline';
      displayValue();
      el('primary').disabled = true;
      el('copy').disabled = true;
      el('origin').removeAttribute('href');
      el('qr').classList.add('unavailable');
    }
  } finally {
    if (current === revision) {
      busy = false;
      timer = setTimeout(() => { if (!document.hidden) void update(); }, state?.link === 'online' && !state.inviting ? 5000 : 1250);
    }
  }
}
for (const id of Object.keys(names)) el(id).onclick = () => {
  if (busy || id === slot) return;
  slot = id;
  el('primary').hidden = el('clear').hidden = true;
  displayValue();
  void update();
};
el('primary').onclick = () => update(state?.pending ? 'accept' : 'invite');
el('clear').onclick = () => {
  if (!state?.paired) return void update('cancel');
  if (confirm('解除' + names[slot] + '的配对？该设备将立即失去访问权限。')) void update('reset');
};
el('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(state.origin + '/');
    clearTimeout(copied);
    el('copy').textContent = '已复制';
    copied = setTimeout(() => { el('copy').textContent = '复制地址'; }, 1800);
  } catch { el('issue').textContent = '请选中并复制工作台地址。'; }
};
document.addEventListener('visibilitychange', () => { if (!document.hidden) void update(); });
void update();

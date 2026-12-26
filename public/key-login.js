'use strict';
const el = id => document.getElementById(id);
const form = el('pair-form'), key = el('api-key'), provider = el('provider');
let ready = false, demo = false, busy = false;
function fail(message) {
  el('pair-error').textContent = message;
  el('pair-error').hidden = false;
}
async function bootstrap() {
  try {
    const response = await fetch(new URL('api/bootstrap', document.baseURI),
      { credentials: 'same-origin', cache: 'no-store', headers: { 'X-Chat-Bridge': '1' } });
    if (!response.ok) throw new Error();
    const data = await response.json();
    demo = data.demo;
    provider.replaceChildren(...data.providers.map(node => new Option(node.label, node.id)));
    provider.disabled = data.providers.length === 1;
    if (demo) {
      el('key-title').textContent = '试用 Codex';
      el('key-intro').textContent = '选择演示账号，体验各自独立的聊天记录。';
      el('key-privacy').textContent = '本机演示使用模拟回复，不接收真实 Key，不消耗额度。';
      el('demo-choices').hidden = false;
    } else {
      key.required = true;
      el('key-entry').hidden = false;
      el('connect').hidden = false;
    }
    ready = true;
  } catch { fail('无法读取节点，请检查桥接服务并刷新页面。'); }
}
function clearError() { el('pair-error').hidden = true; }
key.addEventListener('input', clearError);
provider.addEventListener('change', clearError);
el('reveal').addEventListener('click', () => {
  const show = key.type === 'password';
  key.type = show ? 'text' : 'password';
  el('reveal').textContent = show ? '隐藏' : '显示';
  el('reveal').setAttribute('aria-pressed', String(show));
});
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy || !ready) return;
  const data = demo ? { provider: provider.value, demo: event.submitter?.dataset.demo }
    : { provider: provider.value, key: key.value.trim() };
  if (!demo && !data.key) return fail('请先输入 API Key。');
  busy = true;
  const fixedProvider = provider.disabled;
  provider.disabled = true;
  key.readOnly = true;
  key.type = 'password';
  el('reveal').textContent = '显示';
  el('reveal').setAttribute('aria-pressed', 'false');
  el('pair-error').hidden = true;
  for (const button of form.querySelectorAll('button')) button.disabled = true;
  el('connect').textContent = '正在核对 Key…';
  try {
    const response = await fetch(new URL('api/login', document.baseURI), {
      method: 'POST', body: JSON.stringify(data), credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-Chat-Bridge': '1' },
    });
    const value = await response.json();
    if (!response.ok || !value.ok) {
      fail(value.error || '登录失败，请核对 Key。');
      return;
    }
    key.value = '';
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel('codex-key-session');
      channel.postMessage('login');
      channel.close();
    }
    location.reload();
  } catch { fail('连接暂时中断，请检查网络后重试。'); }
  finally {
    busy = false;
    provider.disabled = fixedProvider;
    key.readOnly = false;
    el('connect').textContent = '登录工作台';
    for (const button of form.querySelectorAll('button')) button.disabled = false;
  }
});
window.addEventListener('pagehide', () => { key.value = ''; });
void bootstrap();

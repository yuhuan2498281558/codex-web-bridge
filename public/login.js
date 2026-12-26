'use strict';
const input = document.getElementById('pair-code');
const button = document.getElementById('connect');
const feedback = document.getElementById('pair-error');
const form = document.getElementById('pair-form');
if (location.hostname === '127.0.0.1' && location.port) {
  document.getElementById('pair-path').textContent += '\\pair-' + location.port + '.txt';
}
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (button.disabled) return;
  const code = input.value.toUpperCase().replace(/[\s-]/g, '');
  feedback.hidden = true;
  button.disabled = true;
  button.textContent = '正在连接…';
  try {
    if (!/^[2-9A-HJ-NP-Z]{16}$/.test(code)) throw new Error('请填写完整的 16 位配对码。');
    const response = await fetch(new URL('api/login', document.baseURI), {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Chat-Bridge': '1' },
      body: JSON.stringify({ code }), credentials: 'same-origin', cache: 'no-store',
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error || '连接失败，请重试。');
    input.value = '';
    location.reload();
  } catch (error) {
    feedback.textContent = error instanceof TypeError || error instanceof SyntaxError
      ? '暂时无法连接，请检查桥接是否在线。' : error.message;
    feedback.hidden = false;
    button.disabled = false;
    button.textContent = '连接工作台';
    input.select();
  }
});

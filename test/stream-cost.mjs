import assert from 'node:assert/strict';
import { appendFrame } from '../key/frames.mjs';

// Compare the serialized NDJSON for precisely the same snapshots. No claim
// about TLS framing, compression, network latency or provider token speed.
const full = data => ({ type: 'snapshot', ...data });
const bytes = frame => Buffer.byteLength(JSON.stringify(frame) + '\n');
const content = '这一轮用于验证增量传输和断线恢复。页面显示文字、emoji 🟢、表格和代码。\n';
const prior = { id: 'prior', status: 'completed', messages: [
  { id: '1-u', role: 'user', text: '请整理接口文档。' },
  { id: '1-a', role: 'assistant', text: content.repeat(50) },
] };
function snapshot(length, running) {
  return { turns: [prior, { id: 'current', status: running ? 'inProgress' : 'completed', messages: [
    { id: '2-u', role: 'user', text: '请补充下一节。' },
    { id: '2-a', role: 'assistant', text: content.repeat(length) },
  ] }], running, desktopRunning: false, desktopAttached: false };
}
const result = [];
for (const pieces of [5, 50, 250]) {
  let oldBytes = 0, newBytes = 0, previous, rendered = '', deltas = 0;
  for (let i = 1; i <= pieces + 1; i++) {
    const current = snapshot(Math.min(i, pieces), i <= pieces);
    const delta = appendFrame(previous, current);
    oldBytes += bytes(full(current));
    newBytes += bytes(delta || full(current));
    if (delta) {
      deltas++;
      assert.equal(delta.offset, rendered.length);
      rendered += delta.text;
    } else rendered = current.turns[1].messages[1].text;
    assert.equal(rendered, current.turns[1].messages[1].text);
    previous = current;
  }
  result.push({ pieces, chars: content.repeat(pieces).length, deltas, oldBytes, newBytes,
    reductionPercent: Number((100 * (1 - newBytes / oldBytes)).toFixed(1)) });
}
console.log(JSON.stringify(result, null, 2));

import assert from 'node:assert/strict';
import { phoneFrame } from '../phone/frames.mjs';

// Identical 160 ms samples, without TLS, SSH, history requests or attachment bytes.
const result = [];
const size = frame => Buffer.byteLength(JSON.stringify(frame) + '\n');
for (const [name, part, tools] of [
  ['text', '这是一条测试消息', false],
  ['code', '  const value = await load(id); // 数据\n', false],
  ['tools', '进度与代码 👩‍💻\n', true],
]) {
  let previous, reconstructed, deltas = 0, fullBytes = 0, wireBytes = 0;
  for (let i = 0; i <= 376; i++) {
    const running = i <= 375;
    const messages = [{ id: 'u', role: 'user', text: '请核对项目' }];
    if (tools) messages.push({ id: 'cmd', role: 'activity', text: i < 50 ? '运行中' : '完成' });
    messages.push({ id: 'a', role: 'assistant', text: part.repeat(Math.min(i, 375)) });
    const next = { turns: [{ id: 'turn', status: running ? 'inProgress' : 'completed', messages }],
      running, desktopRunning: false, desktopAttached: false };
    const full = { type: 'snapshot', ...next };
    const frame = phoneFrame(previous, next);
    fullBytes += size(full);
    if (frame === undefined) {
      reconstructed = structuredClone(next);
      wireBytes += size(full);
    } else if (frame) {
      const item = reconstructed.turns.at(-1).messages.find(m => m.id === frame.itemId);
      assert.equal(item.text.length, frame.offset);
      item.text += frame.text;
      deltas++;
      wireBytes += size(frame);
    }
    assert.deepEqual(reconstructed, next);
    previous = next;
  }
  assert.ok(deltas >= 374 && wireBytes < fullBytes / 10);
  result.push({ name, frames: 377, deltas, fullBytes, wireBytes, savedPercent: +(100 * (1 - wireBytes / fullBytes)).toFixed(2) });
}
console.log(JSON.stringify(result, null, 2));

import test from 'node:test';
import assert from 'node:assert/strict';
import { phoneFrame } from '../phone/frames.mjs';

function snapshot(text, desktop = false) {
  return { running: !desktop, desktopRunning: desktop, desktopAttached: desktop,
    turns: [{ id: 'older', status: 'completed', messages: [] },
      { id: 'live', status: desktop ? 'awaitingStatus' : 'inProgress', messages: [
        { id: 'u', role: 'user', text: '问题', files: ['文件.txt'] },
        { id: 'c', role: 'activity', text: '命令', running: true },
        { id: 'a', role: 'assistant', text },
      ] }] };
}

test('phone stream supports local jobs and desktop writers across emoji, commands and new baselines', () => {
  for (const desktop of [true, false]) {
    const a = snapshot('已完成 🧪', desktop), b = snapshot('已完成 🧪\n继续', desktop);
    assert.equal(phoneFrame(undefined, a), undefined);
    assert.equal(phoneFrame(a, structuredClone(a)), null);
    assert.deepEqual(phoneFrame(a, b), { type: 'delta', turnId: 'live', itemId: 'a', offset: 6, text: '\n继续' });
    assert.equal(phoneFrame(b, a), undefined);
    assert.equal(phoneFrame(undefined, b), undefined);
    for (const mutate of [
      v => v.running = !v.running, v => v.desktopAttached = !v.desktopAttached,
      v => v.turns[0].messages.push({id:'x'}), v => v.turns[1].status = 'completed',
      v => v.turns[1].id = 'next', v => v.turns[1].messages[0].files.push('more.pdf'),
      v => v.turns[1].messages[1].running = false, v => v.turns[1].messages[2].commentary = true,
      v => v.turns[1].messages[2].outputs = [{ name: 'file.html' }],
      v => v.turns[1].messages[2].text = '改写', v => v.turns[1].messages.reverse(),
    ]) {
      const changed = structuredClone(b);
      mutate(changed);
      assert.equal(phoneFrame(a, changed), undefined);
    }
  }
});

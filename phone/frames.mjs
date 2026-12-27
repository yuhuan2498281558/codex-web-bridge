import { isDeepStrictEqual as same } from 'node:util';

// undefined asks serveLive for a snapshot, null suppresses an unchanged frame.
// Offsets use JS string indices on both ends, including for emoji split across chunks.
export function phoneFrame(previous, current) {
  if (!previous || !(current.running || current.desktopRunning)) return;
  const { turns: before, ...priorFlags } = previous;
  const { turns: after, ...flags } = current;
  if (!same(priorFlags, flags) || !after.length || before.length !== after.length ||
      !same(before.slice(0, -1), after.slice(0, -1))) return;
  const { messages: a, ...priorTurn } = before.at(-1);
  const { messages: b, ...turn } = after.at(-1);
  if (!turn.id || !['inProgress', 'awaitingStatus'].includes(turn.status) ||
      !same(priorTurn, turn) || a.length !== b.length) return;
  let change = null;
  for (let i = 0; i < b.length; i++) {
    if (same(a[i], b[i])) continue;
    // A command, a new file, a second message or a rewrite needs a fresh baseline.
    const { text: oldText, ...priorItem } = a[i];
    const { text, ...item } = b[i];
    if (change || !item.id || item.role !== 'assistant' || !same(priorItem, item) ||
        typeof oldText !== 'string' || typeof text !== 'string' || !text.startsWith(oldText)) return;
    change = { type: 'delta', turnId: turn.id, itemId: item.id, offset: oldText.length, text: text.slice(oldText.length) };
  }
  return change;
}

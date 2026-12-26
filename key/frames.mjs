// An ordered stream starts and ends with a complete snapshot. Only the
// single growing assistant item of a key-mode turn may use append frames.
export function appendFrame(previous, current) {
  if (!previous?.running || !current.running) return;
  const before = previous.turns.at(-1), after = current.turns.at(-1);
  if (!before || before.id !== after?.id || before.status !== 'inProgress' || after.status !== 'inProgress' ||
      before.messages.length !== 2 || after.messages.length !== 2) return;
  const a = before.messages[1], b = after.messages[1];
  if (a.role !== 'assistant' || b.role !== a.role || a.id !== b.id || !b.text.startsWith(a.text)) return;
  if (a.text === b.text) return null;
  return { type: 'delta', turnId: after.id, itemId: b.id, offset: a.text.length, text: b.text.slice(a.text.length) };
}

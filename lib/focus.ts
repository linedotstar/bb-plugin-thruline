// Puts the cursor in a thread's composer, which may only appear after navigating
// there. The banner of each thread listens for its own.

/** A request no banner took in this time is forgotten. */
const WAIT_MS = 10_000;

const listeners = new Map<string, Set<() => void>>();
let wanted: { threadId: string; at: number } | null = null;

export function requestFocus(threadId: string): void {
  const shown = listeners.get(threadId);
  if (shown?.size) {
    wanted = null;
    shown.forEach((focus) => focus());
  } else {
    wanted = { threadId, at: Date.now() };
  }
}

/** Returns what stops listening. */
export function onFocusRequest(threadId: string, focus: () => void): () => void {
  const shown = listeners.get(threadId) ?? new Set();
  listeners.set(threadId, shown.add(focus));
  if (wanted?.threadId === threadId) {
    if (Date.now() - wanted.at < WAIT_MS) focus();
    wanted = null;
  }
  return () => {
    shown.delete(focus);
    if (shown.size === 0) listeners.delete(threadId);
  };
}

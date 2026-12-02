/**
 * "The owner just sent a message in this thread": the composer announces it, and the thread's
 * turn list answers by going back to the bottom (even when the reader had scrolled up), so the
 * message and the reply that follows it are in view. Per thread, in memory, no state kept.
 */
type Listener = () => void;

const listeners = new Map<string, Set<Listener>>();

export function onMessageSent(threadId: string, listener: Listener): () => void {
  let set = listeners.get(threadId);
  if (set === undefined) {
    set = new Set();
    listeners.set(threadId, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(threadId);
  };
}

export function announceMessageSent(threadId: string): void {
  for (const listener of listeners.get(threadId) ?? []) listener();
}

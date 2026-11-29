import { useEffect, useState } from "react";

const EMPTY_COPY = "Type your first message below to start this chat.";
/**
 * A thread's stream has no end marker, so "no turn yet" cannot be told from "not loaded yet" at
 * once: the empty state waits this long (and never shows for a thread with usage, i.e. one that
 * has had turns), so a cold open of an existing thread never flashes it.
 */
const EMPTY_STATE_DELAY_MS = 300;

/** A thread with no turn yet: says what to do, and names the worktree branch when it has one. */
export function ThreadEmpty({ branch }: { branch: string | null }) {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(true), EMPTY_STATE_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  if (!settled) return null;
  return (
    <div data-testid="thread-empty" className="flex flex-col items-center gap-1 py-12 text-center text-sm text-text-muted">
      <p>{EMPTY_COPY}</p>
      {branch === null ? null : (
        <p>
          It works in its own worktree on branch <span className="font-mono text-text">{branch}</span>.
        </p>
      )}
    </div>
  );
}

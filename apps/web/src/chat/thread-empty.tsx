const EMPTY_COPY = "Type your first message below to start this chat.";

/**
 * A thread with no turn yet: says what to do, and names the worktree branch when it has one.
 * Rendered only when the thread's meta says its head seq is 0 (known empty), never while unknown.
 */
export function ThreadEmpty({ branch }: { branch: string | null }) {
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

import type { BoardGit } from "@aftermath/contracts";

/*
 * C2 §5: the project checkout's git line, as text (pure). `main · ↓3 ↑0 · clean · fetched 2 min
 * ago`, plus why the checkout was not fast-forwarded and the last fetch failure when there is one.
 * UI 2 (2026-12-08): the board header no longer shows it; the Source Control panel's sync line
 * (`scm/scm-sync-line.tsx`) shows its fetch part, note and error under the panel's toolbar, whose
 * chips already say the branch and ↑↓.
 */

export const FETCH_NOW = "Fetch now";
export const FETCHING = "Fetching…";
export const UNDO_LAST_SYNC = "Undo last sync";
export const UNDO_SYNC_TITLE = "Undo last sync?";
export const UNDO_SYNC_CONFIRM = "Undo sync";
export const FETCH_PAUSED = "Background fetch is paused. Fetch to start it again.";

/** The Undo confirmation: the branch goes back; cards already started from the synced commit stay. */
export const undoSyncText = (branch: string): string =>
  `Moves ${branch} back to where it was before the last sync. Cards started since keep their base.`;

/** "just now", "5 min ago", "3 h ago", "2 d ago". */
export const ago = (thenMs: number, nowMs: number): string => {
  const s = Math.max(0, Math.round((nowMs - thenMs) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
};

export interface GitLineView {
  /** The status parts, joined with " · " (empty: nothing to show). */
  readonly parts: readonly string[];
  /** Why the checkout was not fast-forwarded, or null. */
  readonly note: string | null;
  /** The last fetch failure (and when the last one worked), or null. */
  readonly error: string | null;
  /** Fetch now applies: on a branch whose upstream is on a remote (not a local `.` upstream). */
  readonly canFetch: boolean;
  /** The checkout's branch (the Undo text, the stale-base badge), or null. */
  readonly branch: string | null;
}

const dirtyText = (dirty: number): string => (dirty === 0 ? "clean" : `${dirty} changed`);

export const gitLineView = (git: BoardGit, nowMs: number): GitLineView => {
  const s = git.status;
  const note = git.note;
  switch (s.state) {
    case "no-git":
      return { parts: [], note: null, error: null, canFetch: false, branch: null };
    case "unsafe-repo":
      return { parts: ["git"], note, error: null, canFetch: false, branch: null };
    case "unborn":
      return { parts: [s.branch, dirtyText(s.dirty)], note, error: null, canFetch: false, branch: s.branch };
    case "detached":
      return { parts: [`detached at ${s.sha.slice(0, 7)}`, dirtyText(s.dirty)], note, error: null, canFetch: false, branch: null };
    case "branch": {
      const parts = [s.branch];
      if (s.upstream !== null) parts.push(`↓${s.behind} ↑${s.ahead}`);
      parts.push(dirtyText(s.dirty));
      const fetchable = s.remote !== null && s.remote !== ".";
      if (fetchable) parts.push(s.lastFetchAt === null ? "never fetched" : `fetched ${ago(s.lastFetchAt, nowMs)}`);
      const error =
        s.fetchError === null
          ? null
          : `Fetch failed: ${s.fetchError}${s.lastFetchAt === null ? "" : ` (last fetched ${ago(s.lastFetchAt, nowMs)})`}`;
      return { parts, note, error, canFetch: fetchable, branch: s.branch };
    }
  }
};

/** UI 2: the panel's sync line: the last fetch ("fetched 2 min ago"), or null when nothing is fetched. */
export const fetchedText = (git: BoardGit, nowMs: number): string | null => {
  const view = gitLineView(git, nowMs);
  return view.canFetch ? (view.parts.at(-1) ?? null) : null;
};

/** The stale-base badge: "Base is 12 commits behind main". */
export const baseBehindText = (n: number, branch: string | null): string =>
  `Base is ${n} commit${n === 1 ? "" : "s"} behind ${branch ?? "the checkout"}`;

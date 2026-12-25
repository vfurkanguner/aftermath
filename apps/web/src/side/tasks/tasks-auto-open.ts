import type { ThreadEvent } from "@aftermath/contracts";
import { getThreadMeta, onWorkspace } from "@/data/store";
import { isTaskListWrite } from "@/data/task-list";
import type { ThreadView } from "@/data/thread-view";
import { onThreadFold } from "@/data/use-thread";
import { getActiveChat, onDockChange } from "@/dock/dock-store";
import { openBackgroundTab } from "../side-tabs-store";

/*
 * The Tasks tab opens itself: the first time a thread's agent writes a task list (a `TodoWrite`
 * with at least one task, or a `TaskCreate`), it gains a Tasks tab if it has none, once
 * it is the chat in front, in the background (`openBackgroundTab`: never activated over another tab, the column never
 * opened, focus never moved). Driven by every batch folded into any thread's view (`onThreadFold`), not by
 * a mounted chat: a hidden chat whose stream was released catches up when it streams again, and
 * that catch-up counts, as does the replay of a view evicted meanwhile. History does not: a write
 * counts when it happened after this window first held the thread's view (`heldSince`, kept
 * across evictions), or when its turn is still running (the app opened mid-run). Once per
 * thread per app session, in renderer memory like the tab sets: a Tasks tab the owner closed stays
 * closed for the rest of the session.
 */

/** Thread ids whose agent already opened (or was refused) a Tasks tab this session. */
const autoOpened = new Set<string>();
/** Threads that wrote a list while another was in front: their tab opens when they come to the front. */
const waiting = new Set<string>();

const openFor = (threadId: string): void => {
  waiting.delete(threadId);
  autoOpened.add(threadId);
  openBackgroundTab(threadId, "tasks");
};

/** Whether `e` is a task-list write made now: after the view was first held, or in a running turn. */
const liveListWrite = (
  threadId: string,
  e: ThreadEvent,
  view: ThreadView,
  heldSince: number,
): boolean => {
  if (e.body.type !== "tool-call" || e.body.parentToolCallId !== undefined) return false;
  if (!isTaskListWrite(e.body.name, e.body.input)) return false;
  const at = Date.parse(e.at);
  if (Number.isFinite(at) && at >= heldSince) return true;
  // An old event: news only while its turn runs (an idle thread's replay is history, however chunked).
  const running = view.turns.findLast((t) => t.turnId === e.turnId)?.state === "running";
  return running && (getThreadMeta(threadId)?.status ?? "idle") !== "idle";
};

/** Starts watching folded batches (and pruning gone threads); returns the stop. Idempotent per install. */
export const installTasksAutoOpen = (): (() => void) => {
  const offFold = onThreadFold((threadId, events, view, heldSince) => {
    if (autoOpened.has(threadId)) return;
    if (!events.some((e) => liveListWrite(threadId, e, view, heldSince))) return;
    // The strip is every chat's: only the thread in front adds its list, not each one at work.
    if (getActiveChat()?.key === threadId) openFor(threadId);
    else waiting.add(threadId);
  });
  const offDock = onDockChange(() => {
    const key = getActiveChat()?.key;
    if (key !== undefined && waiting.has(key)) openFor(key);
  });
  // A thread gone from the workspace (removed with its card or project) is forgotten. Only one the
  // previous snapshot listed: a brand-new thread may fold its first list before any snapshot
  // names it, and forgetting it would let its next list open the tab again.
  let listed = new Set<string>();
  let last: unknown = null;
  const offWorkspace = onWorkspace((workspace) => {
    // The store also emits for agents and errors: the same workspace object lists the same threads.
    if (workspace === last) return;
    last = workspace;
    const ids = new Set<string>();
    for (const entry of workspace.projects) for (const t of entry.threads) ids.add(t.id);
    for (const seen of [autoOpened, waiting]) for (const id of seen) if (listed.has(id) && !ids.has(id)) seen.delete(id);
    listed = ids;
  });
  return () => {
    offFold();
    offDock();
    offWorkspace();
  };
};

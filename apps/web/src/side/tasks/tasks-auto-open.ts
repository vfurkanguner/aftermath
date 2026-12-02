import { useEffect } from "react";
import { liveTaskWrite } from "@/data/task-list";
import type { ThreadView } from "@/data/thread-view";
import { openBackgroundTab } from "../side-tabs-store";

/*
 * The Tasks tab opens itself: the first time a chat's agent writes a task list in a running turn
 * (a replayed old list opens nothing), the chat's column set gains a Tasks tab if it has none, in
 * the background (`openBackgroundTab`: never activated over another tab, the column never opened,
 * focus never moved). Once per chat per app session, in renderer memory like the tab sets
 * themselves: a Tasks tab the owner closed stays closed for the rest of the session.
 */

/** Thread ids whose agent already opened (or was refused) a Tasks tab this session. */
const autoOpened = new Set<string>();

/** Called by a chat's turn list with its folded view: the one place every open chat's stream lands. */
export function useTasksAutoOpen(threadId: string, view: ThreadView): void {
  const call = liveTaskWrite(view);
  useEffect(() => {
    if (call === null || autoOpened.has(threadId)) return;
    autoOpened.add(threadId);
    openBackgroundTab(threadId, "tasks");
  }, [threadId, call]);
}

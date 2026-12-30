import { useMemo, useSyncExternalStore } from "react";
import { botLine } from "@/bots/bot-words";
import { useBots, useHasBots } from "@/bots/bots-store";
import { Icon } from "@/components/ui/icon";
import { useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import { ROW_FOCUS } from "./sidebar-rows";

/* Which list the sidebar shows: the threads or the bots. Kept on this device. */

export type SidebarList = "threads" | "bots";
const KEY = "aftermath:sidebar-list";
const listeners = new Set<() => void>();
const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};
let list: SidebarList = ((): SidebarList => {
  try {
    return localStorage.getItem(KEY) === "bots" ? "bots" : "threads";
  } catch {
    return "threads";
  }
})();
export const showList = (next: SidebarList): void => {
  list = next;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    // Kept for this window only.
  }
  for (const l of listeners) l();
};
/** The bots are the owner's: anyone else has the threads. */
export const useSidebarList = (): SidebarList => {
  const chosen = useSyncExternalStore(subscribe, () => list);
  return useHasBots() ? chosen : "threads";
};

export const HEAD_BUTTON = cn(
  "relative flex size-7 shrink-0 items-center justify-center rounded-lg text-text-muted hover:bg-s3-fill hover:text-text data-[state=open]:bg-s3-fill data-[state=open]:text-text",
  ROW_FOCUS,
);

/** The list's heading, which is also the way to the other one. */
export function ListSwitch() {
  const shown = useSidebarList();
  const has = useHasBots();
  const bots = useBots();
  const workspace = useWorkspace();
  const waiting = useMemo(() => {
    if (shown === "bots" || bots.length === 0) return false;
    const status = new Map((workspace?.projects ?? []).flatMap(({ threads }) => threads.map((t) => [t.id, t.status] as const)));
    return bots.some((b) => botLine(b, status.get(b.threadId)).state === "needs-you");
  }, [bots, workspace, shown]);
  if (!has) {
    return (
      <h2 className="flex min-w-0 flex-1 items-center gap-2.5 text-ui-sm font-normal text-s3-muted">
        <span aria-hidden="true" className="flex size-4.5 shrink-0 items-center justify-center">
          <Icon name="chatCircle" size="sm" />
        </span>
        Threads
      </h2>
    );
  }
  const option = (id: SidebarList, label: string) => (
    <button
      type="button"
      data-testid={`sidebar-list-${id}`}
      aria-pressed={shown === id}
      onClick={() => showList(id)}
      className={cn("relative flex h-7 items-center rounded-md text-ui-row font-semibold text-s3-muted hover:text-text aria-pressed:text-text", ROW_FOCUS)}
    >
      {label}
      {id === "bots" && waiting ? <span role="img" aria-label="One needs you" className="absolute top-1 -right-2 size-1.5 rounded-full bg-status-waiting" /> : null}
    </button>
  );
  return (
    <h2 className="m-0 flex min-w-0 flex-1 items-center gap-3.5">
      {option("threads", "Threads")}
      {option("bots", "Bots")}
    </h2>
  );
}

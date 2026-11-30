import { type ComponentType, useEffect, useState } from "react";
import { useToasts } from "@/board/toast-store";
import { watchAgentStarts } from "@/data/agent-starts";
import { boardLoaded } from "@/data/board-host";
import { useWorkspace } from "@/data/store";
import { useSideLayout } from "@/side/side-layout-store";
import { toastColumnClass } from "./toast-layout";

type ToastStore = typeof import("@/board/toast-store");

/**
 * The bare fallback if the toast host's own chunk fails to load: the store is already loaded
 * (the board chunk imports it), so every start toast still shows its text and Undo. An undo
 * window must never run invisibly.
 */
function FallbackHost({ store }: { store: ToastStore }) {
  const { shown } = store.useToasts();
  const { leftOpen } = useSideLayout();
  return (
    <div data-testid="toast-host" data-fallback="true" role="status" className={toastColumnClass(leftOpen)}>
      {shown.map((t) =>
        t.kind === "start" ? (
          <div key={t.id} data-testid="start-toast" data-run-id={t.runId} className="flex items-center gap-3 rounded-lg border border-border bg-surface-2 px-3 py-2 text-[13px]">
            <span data-testid="start-toast-text">{t.text}</span>
            {t.phase === "expired" ? null : (
              <button type="button" data-testid="start-toast-undo" aria-label="Undo" onClick={() => void store.undoStartToast(t.runId)}>
                Undo
              </button>
            )}
          </div>
        ) : (
          <div key={t.id} data-testid="board-notice" className="rounded-lg border border-border bg-surface-2 px-3 py-2 text-[13px]">
            {t.text}
          </div>
        ),
      )}
    </div>
  );
}

/**
 * Mounts the toast host once, in the shell root, after the board chunk has loaded or the first
 * toast is pushed, whichever comes first. Not only the board pushes: a failed bookmark save and a
 * worktree chat's create failure are notices too (the store is already loaded by `data/store.ts`
 * and `data/bookmarks.ts`), so the chat-only first paint carries the store but not the host.
 */
export function ToastMount() {
  const [Host, setHost] = useState<ComponentType | null>(null);
  // Agent-opened undo windows of this renderer's projects reach the owner wherever they are
  // (phase 13 review I1); the watch restarts only when the set of projects changes.
  const projectKey = useWorkspace()?.projects.map((p) => p.project.id).sort().join("\n") ?? "";
  useEffect(() => (projectKey === "" ? undefined : watchAgentStarts(projectKey.split("\n"))), [projectKey]);
  const pending = useToasts().shown.length > 0;
  const [wanted, setWanted] = useState(false);
  useEffect(() => {
    if (pending) setWanted(true);
  }, [pending]);
  useEffect(() => {
    let alive = true;
    void Promise.race([boardLoaded, wanted ? Promise.resolve() : new Promise<void>(() => undefined)])
      .then(() => import("./toast-host"))
      .then((m) => {
        if (alive) setHost(() => m.ToastHost);
      })
      .catch(async () => {
        const store = await import("@/board/toast-store");
        if (alive) setHost(() => () => <FallbackHost store={store} />);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [wanted]);
  return Host === null ? null : <Host />;
}

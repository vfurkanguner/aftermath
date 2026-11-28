import { type ComponentType, useEffect, useState } from "react";
import { boardLoaded } from "@/data/board-host";

type ToastStore = typeof import("@/board/toast-store");

/**
 * The bare fallback if the toast host's own chunk fails to load: the store is already loaded
 * (the board chunk imports it), so every start toast still shows its text and Undo. An undo
 * window must never run invisibly.
 */
function FallbackHost({ store }: { store: ToastStore }) {
  const { shown } = store.useToasts();
  return (
    <div data-testid="toast-host" data-fallback="true" role="status" className="fixed inset-x-0 bottom-4 z-50 flex flex-col items-center gap-2">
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
 * Mounts the toast host once, in the shell root, after the board chunk has loaded: a toast only
 * ever comes from the board, so the chat-only first paint carries neither the host nor its store.
 */
export function ToastMount() {
  const [Host, setHost] = useState<ComponentType | null>(null);
  useEffect(() => {
    let alive = true;
    void boardLoaded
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
  }, []);
  return Host === null ? null : <Host />;
}

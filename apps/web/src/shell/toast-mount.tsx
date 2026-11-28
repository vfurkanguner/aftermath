import { type ComponentType, useEffect, useState } from "react";
import { boardLoaded } from "@/data/board-host";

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
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  return Host === null ? null : <Host />;
}

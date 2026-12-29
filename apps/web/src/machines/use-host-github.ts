import type { HostGithub } from "@aftermath/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { call } from "@/data/connection";

export interface HostGithubState {
  /** null: not heard yet. */
  readonly now: HostGithub | null;
  /** Connecting or disconnecting. */
  readonly busy: boolean;
  readonly connect: () => void;
  readonly disconnect: () => void;
}

/** GitHub on one of the owner's cloud hosts (null: none that is up). */
export function useHostGithub(hostId: string | null): HostGithubState {
  const [heard, setHeard] = useState<{ readonly hostId: string; readonly now: HostGithub } | null>(null);
  const [busy, setBusy] = useState(false);
  const current = useRef(hostId);
  current.current = hostId;
  useEffect(() => {
    if (hostId === null) return;
    void call((c) => c.GetHostGithub({ hostId })).then((r) => {
      if (r.ok && current.current === hostId) setHeard({ hostId, now: r.value });
    });
  }, [hostId]);
  const change = useCallback(
    (to: "connect" | "disconnect") => {
      if (hostId === null) return;
      setBusy(true);
      void call((c) => (to === "connect" ? c.ConnectHostGithub({ hostId }) : c.DisconnectHostGithub({ hostId }))).then((r) => {
        setBusy(false);
        if (current.current !== hostId) return;
        setHeard({ hostId, now: r.ok ? r.value : { state: to === "connect" ? "signed-out" : "connected", account: null, failure: "failed" } });
      });
    },
    [hostId],
  );
  return { now: heard?.hostId === hostId ? heard.now : null, busy, connect: useCallback(() => change("connect"), [change]), disconnect: useCallback(() => change("disconnect"), [change]) };
}

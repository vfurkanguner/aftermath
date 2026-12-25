import { type AllowedHosts, blockedHostOf, type CardActivity } from "@aftermath/contracts";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { actionErrorCopy } from "@/data/board";
import { call } from "@/data/connection";
import { stillBlocked } from "./blocked-hosts";
import { DrawerSection } from "./drawer-section";

const COPY = {
  title: "Blocked addresses",
  hint: "The sandbox stopped the agent from reaching these. An address you allow works from the agent's next turn, for every sandboxed Claude and Codex agent of this project.",
  allow: "Allow",
  allowLabel: (host: string) => `Allow ${host}`,
} as const;

/**
 * The internet addresses this card's agent was refused (the project's allowed hosts are on), each
 * with a way to allow it. Gone once every one is allowed or the list is off; the activity keeps the
 * record. Only the owner may read the list, so nobody else sees it.
 */
export function BlockedHostsSection({ projectId, activity }: { readonly projectId: string; readonly activity: readonly CardActivity[] }) {
  const [allowed, setAllowed] = useState<AllowedHosts | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const count = useMemo(() => activity.filter((a) => blockedHostOf(a.text) !== null).length, [activity]);
  useEffect(() => {
    if (count === 0) return;
    let live = true;
    void call((c) => c.GetAllowedHosts({ projectId })).then((r) => {
      if (live && r.ok) setAllowed(r.value);
    });
    return () => {
      live = false;
    };
  }, [projectId, count]);

  const hosts = allowed === null ? [] : stillBlocked(activity, allowed);
  if (hosts.length === 0) return null;
  const allow = async (host: string): Promise<void> => {
    setBusy(true);
    const r = await call((c) => c.SetAllowedHosts({ projectId, add: host }));
    setBusy(false);
    if (r.ok) {
      setAllowed(r.value);
      setError(null);
    } else setError(actionErrorCopy(r.error));
  };
  return (
    <DrawerSection title={COPY.title} data-testid="drawer-blocked-hosts">
      <p className="ml-0.5 text-ui-sm text-text-muted">{COPY.hint}</p>
      <ul className="flex flex-col gap-1.5">
        {hosts.map((host) => (
          <li key={host} data-testid="drawer-blocked-host" data-host={host} className="flex items-center gap-2.5 rounded-md bg-s3-fill py-1.5 pr-1.5 pl-3">
            <Icon name="lock" size="sm" className="shrink-0 text-status-warning" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate font-mono text-ui-sm text-text" title={host}>
              {host}
            </span>
            <Button type="button" size="xs" variant="outline" data-testid="drawer-blocked-host-allow" aria-label={COPY.allowLabel(host)} disabled={busy} onClick={() => void allow(host)}>
              {COPY.allow}
            </Button>
          </li>
        ))}
      </ul>
      {error === null ? null : (
        <p role="alert" className="text-ui-sm text-danger">
          {error}
        </p>
      )}
    </DrawerSection>
  );
}

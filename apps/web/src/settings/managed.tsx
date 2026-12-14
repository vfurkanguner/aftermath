import { belowMinimumVersion, type LockableSetting, type TeamPolicyView, updateRequiredNotice } from "@aftermath/contracts";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { call } from "@/data/connection";
import { RowNote } from "./row-note";
import { Badge } from "@/components/ui/badge";
import { Icon } from "@/components/ui/icon";

/*
 * Cloud 4d: the team policy in force on the host whose settings are shown (`AppSettings.policy`).
 * A setting the team locked keeps its control disabled and carries the "Managed by your team"
 * marker; the host refuses a change all the same (`SettingsInvalid` `locked`).
 */

export const MANAGED_LABEL = "Managed by your team";

const PolicyContext = createContext<TeamPolicyView | undefined>(undefined);

export function TeamPolicyProvider({ policy, children }: { readonly policy: TeamPolicyView | undefined; readonly children: ReactNode }) {
  return <PolicyContext.Provider value={policy}>{children}</PolicyContext.Provider>;
}

/** True when the team locked `key` on this host. */
export function useLocked(key: LockableSetting): boolean {
  return useContext(PolicyContext)?.locked.includes(key) ?? false;
}

/** The marker on a locked setting's row. */
export function ManagedBadge({ setting }: { readonly setting: LockableSetting }) {
  return (
    <Badge variant="secondary" data-testid="managed-by-team" data-setting={setting} className="ml-2 align-middle">
      <Icon name="lock" size="sm" aria-hidden="true" />
      {MANAGED_LABEL}
    </Badge>
  );
}

/** A row label with the marker when `setting` is locked. */
export function ManagedLabel({ setting, children }: { readonly setting: LockableSetting; readonly children: ReactNode }) {
  const locked = useLocked(setting);
  return (
    <>
      {children}
      {locked ? <ManagedBadge setting={setting} /> : null}
    </>
  );
}

/**
 * This app is below the team's minimum version: the team's hosts refuse it, so it says to update.
 * The version is this app's own (its local server's); a host's window does not show it.
 */
export function UpdateRequiredNote({ policy }: { readonly policy: TeamPolicyView | undefined }) {
  const [version, setVersion] = useState<string | null>(null);
  const min = policy?.minAppVersion ?? null;
  useEffect(() => {
    if (min === null) return;
    let live = true;
    void call((c) => c.GetAppInfo({})).then((r) => {
      if (live && r.ok) setVersion(r.value.version);
    });
    return () => {
      live = false;
    };
  }, [min]);
  if (min === null || version === null || !belowMinimumVersion({ minAppVersion: min }, version)) return null;
  return (
    <RowNote data-testid="update-required" tone="warning">
      {updateRequiredNotice(min)}
    </RowNote>
  );
}

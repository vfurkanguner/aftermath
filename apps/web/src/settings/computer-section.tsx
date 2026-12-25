import {
  COMPUTER_TIER_COPY,
  COMPUTER_USE_APP_NAME,
  type ComputerGrant,
  type ComputerPermissions,
  type ComputerPrefs,
  type ComputerUseState,
} from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { SettingRow } from "@/components/ui/field";
import { Section } from "@/components/ui/section";
import { Switch } from "@/components/ui/switch";
import { call, onConnected } from "@/data/connection";
import { useThreadMeta } from "@/data/store";
import { RowNote } from "./row-note";
import { ManagedLabel, useLocked } from "./managed";

/** Card 2026-12-11 copy. */
const LABEL = "Let Claude use other apps";
const HINT =
  "In your own threads, Claude can ask to see and use other apps on this Mac. You approve each app; browsers, file managers and script runners stay read-only, and terminals and IDEs left-click only. Sandboxed threads, card runs and scheduled tasks never get this. Turning it off ends every thread's access.";
const WHY = `Turning this on asks macOS for Screen Recording (screenshots of the apps you approve) and Accessibility (clicks, typing and menus in them) for "${COMPUTER_USE_APP_NAME}", a separate helper app. Aftermath itself never gets these permissions, so no agent's commands (card runs included) can see or control your screen.`;
const MISSING_SCREEN = `Screen Recording is off for "${COMPUTER_USE_APP_NAME}": Claude cannot see other apps.`;
const MISSING_AX = `Accessibility is off for "${COMPUTER_USE_APP_NAME}": Claude cannot click or type in other apps.`;
const UNAVAILABLE = `"${COMPUTER_USE_APP_NAME}" could not start on its own macOS account, so computer use does nothing in this build.`;
const UPDATE_FAILED = "Could not save the change. Try again.";
const NO_GRANTS = "No thread may use another app right now.";
const NO_AUDIT = "Nothing done yet.";

const shell = () => window.aftermathShell;

/** The computer-use app's permissions, read or (`ask`) asked for by the server: never Aftermath's own. */
const permissionsOf = async (ask: boolean): Promise<ComputerPermissions | null> => {
  const r = await call((c) => c.ComputerPermissions({ ask }));
  return r.ok ? r.value : null;
};

/** Settings › Computer use: the switch (asks macOS when turned on), each chat's grants with Revoke, the latest actions. */
export function ComputerSection({ computer }: { readonly computer: ComputerPrefs }) {
  const computerLocked = useLocked("computer.claudeUsesApps");
  const [error, setError] = useState<string | null>(null);
  const [perms, setPerms] = useState<ComputerPermissions | null>(null);
  const [state, setState] = useState<ComputerUseState | null>(null);

  useEffect(
    () =>
      onConnected((client) =>
        Stream.runForEach(client.WatchComputerUse({}), (next) => Effect.sync(() => setState(next))),
      ),
    [],
  );

  // Read only (never asks) while the switch is on, so a missing permission is shown.
  useEffect(() => {
    if (!computer.claudeUsesApps) return;
    void permissionsOf(false).then(setPerms);
  }, [computer.claudeUsesApps]);

  const toggle = (claudeUsesApps: boolean): void => {
    setError(null);
    void call((c) => c.UpdateSettings({ computer: { claudeUsesApps } })).then((r) => {
      if (!r.ok) {
        setError(UPDATE_FAILED);
        return;
      }
      // The owner just turned it on: now (and only now) macOS is asked, for the computer-use app.
      if (claudeUsesApps) void permissionsOf(true).then(setPerms);
    });
  };

  return (
    <>
      <Section data-testid="settings-computer" title="Computer use">
        <SettingRow label={<ManagedLabel setting="computer.claudeUsesApps">{LABEL}</ManagedLabel>} hint={HINT}>
          <Switch
            disabled={computerLocked}
            data-testid="computer-toggle"
            data-checked={computer.claudeUsesApps ? "true" : "false"}
            checked={computer.claudeUsesApps}
            onCheckedChange={toggle}
          />
        </SettingRow>
        <RowNote>{WHY}</RowNote>
        {computer.claudeUsesApps && perms !== null && !perms.available ? (
          <RowNote data-testid="computer-unavailable" tone="danger">
            {UNAVAILABLE}
          </RowNote>
        ) : null}
        {computer.claudeUsesApps && perms !== null && perms.available && !perms.screenRecording ? (
          <RowNote data-testid="computer-missing-screen" tone="danger">
            {MISSING_SCREEN}{" "}
            <Button variant="link" size="sm" className="h-auto p-0" onClick={() => shell()?.openPrivacyPane?.("screen")}>
              Open System Settings
            </Button>
          </RowNote>
        ) : null}
        {computer.claudeUsesApps && perms !== null && perms.available && !perms.accessibility ? (
          <RowNote data-testid="computer-missing-accessibility" tone="danger">
            {MISSING_AX}{" "}
            <Button variant="link" size="sm" className="h-auto p-0" onClick={() => shell()?.openPrivacyPane?.("accessibility")}>
              Open System Settings
            </Button>
          </RowNote>
        ) : null}
        {error === null ? null : (
          <RowNote data-testid="settings-error" tone="danger">
            {error}
          </RowNote>
        )}
      </Section>
      <Section data-testid="computer-grants" title="Apps Claude may use">
        {state === null ? null : state.grants.length === 0 ? (
          <RowNote>{NO_GRANTS}</RowNote>
        ) : (
          state.grants.map((g) => <GrantRow key={`${g.threadId}\u0000${g.bundleId}`} grant={g} />)
        )}
      </Section>
      <Section data-testid="computer-audit" title="Latest actions">
        {state === null ? null : state.audit.length === 0 ? (
          <RowNote>{NO_AUDIT}</RowNote>
        ) : (
          <ul className="flex flex-col px-4 py-2 font-mono text-ui-sm text-text-muted">
            {state.audit.map((a, i) => (
              <li key={`${a.at}-${i}`} data-testid="computer-audit-row" className="truncate" title={a.detail}>
                {new Date(a.at).toLocaleTimeString()} · {a.bundleId} · {a.action} · {a.ok ? "done" : "refused"}
                {a.detail === "" ? "" : ` · ${a.detail}`}
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}

function GrantRow({ grant }: { readonly grant: ComputerGrant }) {
  const thread = useThreadMeta(grant.threadId);
  return (
    <SettingRow label={grant.bundleId} hint={`${thread?.title ?? "A thread"} · ${COMPUTER_TIER_COPY[grant.tier]}`}>
      <Button
        data-testid="computer-revoke"
        data-app={grant.bundleId}
        variant="secondary"
        size="sm"
        onClick={() => void call((c) => c.RevokeComputerApp({ threadId: grant.threadId, bundleId: grant.bundleId }))}
      >
        Revoke
      </Button>
    </SettingRow>
  );
}

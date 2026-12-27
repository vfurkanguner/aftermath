import type { AgentCliPrefs, AgentCliStatus } from "@aftermath/contracts";
import { useState } from "react";
import { SettingRow } from "@/components/ui/field";
import { Section } from "@/components/ui/section";
import { Switch } from "@/components/ui/switch";
import { call } from "@/data/connection";
import { RowNote } from "./row-note";

const LABEL = "Keep agent CLIs up to date";
const HINT = "Updates Codex and Antigravity while no thread uses them, so new models show up.";
const UPDATE_FAILED = "Could not save the change. Try again.";

/** "Codex 0.180.0 · Antigravity 1.6.1", with what is going on now; null: nothing known yet. */
export const cliLine = (status: AgentCliStatus | undefined): string | null => {
  const parts = (status?.clis ?? [])
    .filter((c) => c.state !== "failed")
    .map((c) => (c.state === "updating" ? `Updating ${c.label}…` : `${c.label}${c.version === undefined ? "" : ` ${c.version}`}`));
  return parts.length === 0 ? null : parts.join(" · ");
};

/** Settings › Accounts: the agents' own command-line tools (`agentCli.autoUpdate`). */
export function AgentCliSection({ prefs, status }: { readonly prefs: AgentCliPrefs; readonly status: AgentCliStatus | undefined }) {
  const [error, setError] = useState<string | null>(null);
  const update = (autoUpdate: boolean): void => {
    setError(null);
    void call((c) => c.UpdateSettings({ agentCli: { autoUpdate } })).then((r) => {
      if (!r.ok) setError(UPDATE_FAILED);
    });
  };
  const line = cliLine(status);
  return (
    <Section data-testid="settings-agent-cli" title="Agent CLIs">
      <SettingRow label={LABEL} hint={HINT}>
        <Switch
          data-testid="agent-cli-auto-update"
          data-checked={prefs.autoUpdate ? "true" : "false"}
          checked={prefs.autoUpdate}
          onCheckedChange={update}
          aria-label={LABEL}
        />
      </SettingRow>
      {line === null ? null : <RowNote data-testid="agent-cli-versions">{line}</RowNote>}
      {(status?.clis ?? [])
        .filter((c) => c.state === "failed")
        .map((c) => (
          <RowNote key={c.agent} data-testid={`agent-cli-failed-${c.agent}`} tone="warning">
            {`${c.label}${c.version === undefined ? "" : ` ${c.version}`} couldn't update${c.message === undefined ? "." : `: ${c.message}`}`}
          </RowNote>
        ))}
      {error === null ? null : (
        <RowNote data-testid="settings-error" tone="danger">
          {error}
        </RowNote>
      )}
    </Section>
  );
}

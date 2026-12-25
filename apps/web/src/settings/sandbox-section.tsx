import {
  agentThreadSandbox,
  newChatSandbox,
  SANDBOX_EXTRA_PATHS_MAX,
  type SandboxPrefs,
  type SettingsInvalidReason,
} from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { SettingRow } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { ListItem } from "@/components/ui/list-item";
import { Section } from "@/components/ui/section";
import { StatusBadge } from "@/components/ui/status";
import { Switch } from "@/components/ui/switch";
import { call } from "@/data/connection";
import { pickFolderForHost } from "@/remote/host-folder-picker";
import { cn } from "@/lib/utils";
import { APPROVALS_HINT, APPROVALS_LABEL, ApprovalsControl } from "./approvals-control";
import { RowNote } from "./row-note";
import { ManagedLabel, useLocked } from "./managed";

const EXPLANATION =
  "Sandboxed, shell commands can write only inside the thread's folder, temp folders and package caches.";
const NEW_CHATS_LABEL = "Sandbox new threads";
const NEW_CHATS_ON_HINT = "New threads start sandboxed. Each thread's header menu can still turn it off.";
const NEW_CHATS_OFF_HINT =
  "New threads start unsandboxed: their shell commands can write anywhere on your Mac. Each thread's header menu can turn it on.";
const AGENT_THREADS_LABEL = "Sandbox agent threads";
const AGENT_THREADS_ON_HINT = "Threads the board starts (cards, reviews and goal plans) start sandboxed.";
const AGENT_THREADS_OFF_HINT =
  "Threads the board starts (cards, reviews and goal plans) start unsandboxed: their commands and tests can read and write anywhere on your Mac. Antigravity, Muse and work from a sandboxed thread or a guest stay sandboxed.";
/** The built-in write roots, shown read-only (the server composes the real paths per turn). */
const FIXED_PATHS: ReadonlyArray<string> = [
  "The thread's folder (a card thread: its worktree and the repository's git folder)",
  "Temporary folders",
  "Package caches (npm, pnpm, yarn, cargo, pip and the like)",
];
const FIXED_HEADING = "Always writable";
const EXTRA_HEADING = "Extra folders commands may write to";
const EXTRA_EMPTY = "None added.";
const LIMIT_NOTE = `At most ${SANDBOX_EXTRA_PATHS_MAX} extra folders.`;
const SAVE_FAILED = "Could not save the change. Try again.";

/** The server's reason for refusing a path, in the owner's words. */
const REASON_COPY: Readonly<Record<SettingsInvalidReason, string>> = {
  empty: "The path is empty.",
  relative: "The path must be absolute (start with /).",
  "not-normalised": "The path must not contain ., .., doubled or trailing slashes.",
  "too-long": "The path is too long.",
  root: "The root folder (/) and top-level folders can never be writable.",
  home: "Your home folder itself can never be writable. Pick a folder inside it.",
  protected:
    "This folder is, holds or sits inside a protected location (SSH or cloud keys, shell startup files, LaunchAgents).",
  "on-path":
    "This folder is, holds or sits inside a folder on your PATH: a program planted there would run outside the sandbox.",
  "claude-dir": "Folders inside ~/.claude or an account's config folder are protected.",
  duplicate: "This folder is already in the list.",
  locked: "Your team manages this setting.",
};

interface PathError {
  readonly path: string;
  readonly index: number | null;
  readonly text: string;
}

const tagOf = (e: unknown): string | null =>
  typeof e === "object" && e !== null && "_tag" in e ? String((e as { _tag: unknown })._tag) : null;

/** What a stored path that stopped being valid says on its row (review P9-M2). */
const STALE_PREFIX = "No longer allowed: ";

/**
 * Sandbox: the fixed write roots, and the owner's extra folders (add through the picker, remove).
 * `issues` is the server's check of each stored path as things stand now (review P9-M2): a path
 * that stopped being valid is marked on its row with its reason, and turns refuse it by name.
 */
export function SandboxSection({
  sandbox,
  issues,
}: {
  readonly sandbox: SandboxPrefs;
  readonly issues?: ReadonlyArray<SettingsInvalidReason | null> | undefined;
}) {
  const [error, setError] = useState<PathError | null>(null);
  const [busy, setBusy] = useState(false);
  const paths = sandbox.extraWritePaths;

  const newChats = newChatSandbox(sandbox);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const newChatsLocked = useLocked("sandbox.newChats");
  const agentThreads = agentThreadSandbox(sandbox, newChatsLocked);
  // The section is replaced whole on the server: every save sends the other fields as they stand.
  const saveSwitch = (change: Pick<SandboxPrefs, "newChats" | "agentThreads">): void => {
    setSwitchError(null);
    void call((c) => c.UpdateSettings({ sandbox: { ...sandbox, ...change } })).then((r) => {
      if (!r.ok) setSwitchError(SAVE_FAILED);
    });
  };
  const setNewChats = (on: boolean): void => saveSwitch({ newChats: on ? "on" : "off" });

  const save = async (next: ReadonlyArray<string>, attempted: string): Promise<void> => {
    setBusy(true);
    setError(null);
    const r = await call((c) => c.UpdateSettings({ sandbox: { ...sandbox, extraWritePaths: next } }));
    setBusy(false);
    if (r.ok) return;
    if (tagOf(r.error) === "SettingsInvalid") {
      const e = r.error as { reason: SettingsInvalidReason; index?: number };
      setError({ path: attempted, index: e.index ?? null, text: REASON_COPY[e.reason] });
    } else {
      setError({ path: attempted, index: null, text: SAVE_FAILED });
    }
  };

  const add = async (): Promise<void> => {
    const picked = await pickFolderForHost();
    if (!picked) return;
    await save([...paths, picked], picked);
  };

  return (
    <>
      <Section data-testid="settings-sandbox" title="Sandbox" description={EXPLANATION}>
        <SettingRow
          label={<ManagedLabel setting="sandbox.newChats">{NEW_CHATS_LABEL}</ManagedLabel>}
          hint={newChats === "on" ? NEW_CHATS_ON_HINT : NEW_CHATS_OFF_HINT}
        >
          <Switch disabled={newChatsLocked} data-testid="sandbox-new-chats" data-checked={newChats === "on" ? "true" : "false"} checked={newChats === "on"} onCheckedChange={setNewChats} />
        </SettingRow>
        <SettingRow label={AGENT_THREADS_LABEL} hint={agentThreads === "on" ? AGENT_THREADS_ON_HINT : AGENT_THREADS_OFF_HINT}>
          <Switch
            // A team that locks new threads to sandboxed holds for the board's too.
            disabled={newChatsLocked && newChats === "on"}
            data-testid="sandbox-agent-threads"
            data-checked={agentThreads === "on" ? "true" : "false"}
            checked={agentThreads === "on"}
            onCheckedChange={(on) => saveSwitch({ agentThreads: on ? "on" : "off" })}
          />
        </SettingRow>
        <SettingRow label={<ManagedLabel setting="sandbox.newChatMode">{APPROVALS_LABEL}</ManagedLabel>} hint={APPROVALS_HINT}>
          <ApprovalsControl sandbox={sandbox} onSaved={(ok) => setSwitchError(ok ? null : SAVE_FAILED)} />
        </SettingRow>
        {switchError === null ? null : (
          <RowNote data-testid="settings-error" tone="danger">
            {switchError}
          </RowNote>
        )}
      </Section>
      <Section title={FIXED_HEADING}>
        <ul data-testid="sandbox-fixed-list" className="flex flex-col divide-y divide-border">
          {FIXED_PATHS.map((p) => (
            <li key={p}>
              <ListItem
                icon={<Icon name="folderLock" size="md" />}
                title={p}
                trailing={<StatusBadge tone="neutral">Built in</StatusBadge>}
                className="rounded-none px-4 py-2.5"
              />
            </li>
          ))}
        </ul>
      </Section>
      <Section
        title={EXTRA_HEADING}
        description={LIMIT_NOTE}
        actions={
          <Button
            data-testid="sandbox-path-add"
            variant="secondary"
            size="sm"
            onClick={() => void add()}
            disabled={busy || paths.length >= SANDBOX_EXTRA_PATHS_MAX}
          >
            <Icon name="folderAdd" size="sm" />
            Add folder…
          </Button>
        }
      >
        <ul data-testid="sandbox-path-list" className="flex flex-col divide-y divide-border">
          {paths.length === 0 ? <li className="px-4 py-2.5 text-ui-sm text-text-muted">{EXTRA_EMPTY}</li> : null}
          {paths.map((p, index) => {
            const stale = issues?.[index] ?? null;
            const invalid = error?.index === index || stale !== null;
            return (
              <li
                key={p}
                data-testid="sandbox-path-row"
                data-invalid={invalid ? "true" : undefined}
                data-issue={stale ?? undefined}
                className={cn(invalid && "bg-status-danger-bg")}
              >
                <ListItem
                  icon={<Icon name="folder" size="md" className={invalid ? "text-status-danger" : undefined} />}
                  title={
                    <span className="font-mono" title={p}>
                      {p}
                    </span>
                  }
                  meta={
                    stale === null ? undefined : (
                      <span data-testid="sandbox-path-issue" className="text-status-danger">
                        {STALE_PREFIX}
                        {REASON_COPY[stale]}
                      </span>
                    )
                  }
                  trailing={
                    <Button
                      data-testid="sandbox-path-remove"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Remove ${p}`}
                      disabled={busy}
                      onClick={() =>
                        void save(
                          paths.filter((_, i) => i !== index),
                          p,
                        )
                      }
                    >
                      <Icon name="close" size="sm" />
                    </Button>
                  }
                  className="rounded-none px-4 py-2.5"
                />
              </li>
            );
          })}
        </ul>
        {error === null ? null : (
          <RowNote data-testid="sandbox-path-error" tone="danger">
            <span className="font-mono">{error.path}</span>
            {" — "}
            {error.text}
          </RowNote>
        )}
      </Section>
    </>
  );
}

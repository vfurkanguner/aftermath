import {
  newChatSandbox,
  SANDBOX_EXTRA_PATHS_MAX,
  type SandboxPrefs,
  type SettingsInvalidReason,
} from "@aftermath/contracts";
import { XIcon } from "lucide-react";
import { useState } from "react";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { ActionButton, Row, Section, Switch } from "./controls";

const EXPLANATION =
  "Sandboxed, shell commands can write only inside the chat's folder, temp folders and package caches.";
const NEW_CHATS_LABEL = "Sandbox new chats";
const NEW_CHATS_ON_HINT = "New chats start sandboxed. Each chat's header menu can still turn it off.";
const NEW_CHATS_OFF_HINT =
  "New chats start unsandboxed: their shell commands can write anywhere on your Mac. Each chat's header menu can turn it on. Card chats stay sandboxed.";
/** The built-in write roots, shown read-only (the server composes the real paths per turn). */
const FIXED_PATHS: ReadonlyArray<string> = [
  "The chat's folder (a card chat: its worktree and the repository's git folder)",
  "Temporary folders",
  "Package caches (npm, pnpm, yarn, cargo, pip and the like)",
];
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
  // The section is replaced whole on the server: every save sends the other field as it stands.
  const setNewChats = (on: boolean): void => {
    setSwitchError(null);
    void call((c) => c.UpdateSettings({ sandbox: { ...sandbox, newChats: on ? "on" : "off" } })).then((r) => {
      if (!r.ok) setSwitchError(SAVE_FAILED);
    });
  };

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
    const picked = await window.aftermathShell?.pickFolder();
    if (!picked) return;
    await save([...paths, picked], picked);
  };

  return (
    <Section testId="settings-sandbox" title="Sandbox" note={EXPLANATION}>
      <Row label={NEW_CHATS_LABEL} hint={newChats === "on" ? NEW_CHATS_ON_HINT : NEW_CHATS_OFF_HINT}>
        <Switch
          testId="sandbox-new-chats"
          label={NEW_CHATS_LABEL}
          checked={newChats === "on"}
          onChange={setNewChats}
        />
      </Row>
      {switchError === null ? null : (
        <div data-testid="settings-error" role="alert" className="px-4 py-2 text-xs text-danger">
          {switchError}
        </div>
      )}
      <ul data-testid="sandbox-fixed-list" className="flex flex-col gap-1 px-4 py-2.5">
        {FIXED_PATHS.map((p) => (
          <li key={p} className="text-xs text-text-muted">
            {p}
          </li>
        ))}
      </ul>
      <div className="flex flex-col gap-2 px-4 py-2.5">
        <div className="flex items-center justify-between gap-3">
          <span className="text-[13px] text-text">{EXTRA_HEADING}</span>
          <ActionButton
            testId="sandbox-path-add"
            onClick={() => void add()}
            disabled={busy || paths.length >= SANDBOX_EXTRA_PATHS_MAX}
          >
            Add folder…
          </ActionButton>
        </div>
        <ul data-testid="sandbox-path-list" className="flex flex-col gap-1">
          {paths.length === 0 ? <li className="text-xs text-text-muted">{EXTRA_EMPTY}</li> : null}
          {paths.map((p, index) => {
            const stale = issues?.[index] ?? null;
            const invalid = error?.index === index || stale !== null;
            return (
            <li
              key={p}
              data-testid="sandbox-path-row"
              data-invalid={invalid ? "true" : undefined}
              data-issue={stale ?? undefined}
              className={cn(
                "flex items-center gap-2 rounded-md bg-surface-2 px-2.5 py-1 text-xs text-text",
                invalid && "ring-1 ring-danger",
              )}
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-mono" title={p}>
                  {p}
                </span>
                {stale === null ? null : (
                  <span data-testid="sandbox-path-issue" className="text-danger">
                    {STALE_PREFIX}
                    {REASON_COPY[stale]}
                  </span>
                )}
              </span>
              <button
                type="button"
                data-testid="sandbox-path-remove"
                aria-label={`Remove ${p}`}
                disabled={busy}
                onClick={() =>
                  void save(
                    paths.filter((_, i) => i !== index),
                    p,
                  )
                }
                className="flex size-6 shrink-0 items-center justify-center rounded text-text-muted hover:bg-border hover:text-text disabled:opacity-50"
              >
                <XIcon className="size-3.5" />
              </button>
            </li>
            );
          })}
        </ul>
        {error === null ? null : (
          <div data-testid="sandbox-path-error" role="alert" className="text-xs text-danger">
            <span className="font-mono">{error.path}</span>
            {" — "}
            {error.text}
          </div>
        )}
        <p className="text-xs text-text-muted">{LIMIT_NOTE}</p>
      </div>
    </Section>
  );
}

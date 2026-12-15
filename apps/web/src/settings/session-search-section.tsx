import type { SessionIndexStatus, SessionSearchPrefs } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { SettingRow } from "@/components/ui/field";
import { Section } from "@/components/ui/section";
import { Switch } from "@/components/ui/switch";
import {
  clearSessionIndex,
  SESSION_SEARCH_LEAD,
  SESSION_SEARCH_SAVE_FAILED,
  sessionIndexStatus,
  setSessionSearchEnabled,
} from "@/data/session-search";
import { RowNote } from "./row-note";

/** Card 2026-12-14 copy. */
const LABEL = "Search sessions started outside Aftermath";
const HINT = `${SESSION_SEARCH_LEAD} Your own Aftermath chats are always searchable; this adds Claude Code sessions from the terminal and Codex sessions (read through Codex's own app-server).`;
const PRIVACY =
  "Only user and assistant text is indexed, on this Mac: tool output is left out, secret-looking strings (API keys, tokens) are masked first, and nothing is sent anywhere. Turning it off deletes the index of outside sessions.";

/** "12 Claude Code sessions indexed." */
export const indexedCopy = (status: SessionIndexStatus): string => {
  const n = status.claudeCodeSessions + status.codexSessions;
  return `${n} outside ${n === 1 ? "session" : "sessions"} indexed${status.refreshing ? " (indexing…)" : ""}.`;
};

/** Settings › Agent Session Search: the switch, what is indexed, and Clear. */
export function SessionSearchSection({ prefs }: { readonly prefs: SessionSearchPrefs }) {
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<SessionIndexStatus | null>(null);

  useEffect(() => {
    let alive = true;
    void sessionIndexStatus().then((s) => {
      if (alive) setStatus(s);
    });
    return () => {
      alive = false;
    };
  }, [prefs.enabled]);

  const toggle = (enabled: boolean): void => {
    setError(null);
    void setSessionSearchEnabled(enabled).then((ok) => {
      if (!ok) setError(SESSION_SEARCH_SAVE_FAILED);
      else void sessionIndexStatus().then(setStatus);
    });
  };

  const clear = (): void => {
    setError(null);
    void clearSessionIndex().then((s) => (s === null ? setError(SESSION_SEARCH_SAVE_FAILED) : setStatus(s)));
  };

  return (
    <Section data-testid="settings-session-search" title="Agent Session Search">
      <SettingRow label={LABEL} hint={HINT}>
        <Switch
          data-testid="session-search-toggle"
          data-checked={prefs.enabled ? "true" : "false"}
          checked={prefs.enabled}
          onCheckedChange={toggle}
        />
      </SettingRow>
      <RowNote>{PRIVACY}</RowNote>
      {status === null ? null : (
        <SettingRow label="Indexed" hint={status.codexNote ?? undefined}>
          <span className="flex items-center gap-3">
            <span data-testid="session-search-indexed" className="text-ui-sm text-text-muted tabular-nums">
              {indexedCopy(status)}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="session-search-clear"
              disabled={status.claudeCodeSessions + status.codexSessions === 0}
              onClick={clear}
            >
              Clear
            </Button>
          </span>
        </SettingRow>
      )}
      {error === null ? null : (
        <RowNote data-testid="settings-error" tone="danger">
          {error}
        </RowNote>
      )}
    </Section>
  );
}

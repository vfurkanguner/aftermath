import { BROWSER_ALLOWLIST_MAX, type BrowserPrefs, parseAllowlistEntry } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { call } from "@/data/connection";
import { Row, Section, Switch } from "./controls";

/** Spec copy (2026-12-07 §1). */
const LABEL = "Let Claude use the browser";
const HINT =
  "In your own chats, Claude can open pages in the chat's Browser tab, read them, click, type and take screenshots. Off, the tab still works by hand.";
const ALLOWLIST_LABEL = "Agent allowlist";
const ALLOWLIST_HINT =
  "Empty: Claude may open any http(s) address. Otherwise only these hosts, one per line: localhost, *.example.com, 127.0.0.1:3000. Your own typing is never limited.";
const SAVE = "Save";
const UPDATE_FAILED = "Could not save the change. Try again.";
const badEntry = (entry: string): string => `"${entry}" is not a host (use example.com, *.example.com or host:port).`;
const tooMany = `At most ${BROWSER_ALLOWLIST_MAX} entries.`;

const linesOf = (text: string): string[] =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");

/** Browser: the switch for Claude's browser tools, and the agent allowlist under Advanced. */
export function BrowserSection({ browser }: { readonly browser: BrowserPrefs }) {
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState(() => browser.agentAllowlist.join("\n"));
  const stored = browser.agentAllowlist.join("\n");
  useEffect(() => setDraft(stored), [stored]);

  const save = (next: BrowserPrefs): void => {
    setError(null);
    void call((c) => c.UpdateSettings({ browser: next })).then((r) => {
      if (!r.ok) setError(UPDATE_FAILED);
    });
  };
  const saveList = (): void => {
    const entries = linesOf(draft);
    const bad = entries.find((e) => parseAllowlistEntry(e) === null);
    if (bad !== undefined) {
      setError(badEntry(bad));
      return;
    }
    if (entries.length > BROWSER_ALLOWLIST_MAX) {
      setError(tooMany);
      return;
    }
    save({ ...browser, agentAllowlist: entries });
  };
  const dirty = linesOf(draft).join("\n") !== stored;

  return (
    <Section testId="settings-browser" title="Browser">
      <Row label={LABEL} hint={HINT}>
        <Switch
          testId="browser-toggle-claude"
          label={LABEL}
          checked={browser.claudeUsesBrowser}
          onChange={(claudeUsesBrowser) => save({ ...browser, claudeUsesBrowser })}
        />
      </Row>
      <details data-testid="browser-advanced" className="group px-4 py-2.5">
        <summary className="cursor-pointer text-[13px] text-text-muted select-none hover:text-text">Advanced</summary>
        <div className="mt-2 flex flex-col gap-2">
          <label htmlFor="browser-allowlist" className="flex flex-col gap-0.5">
            <span className="text-[13px] text-text">{ALLOWLIST_LABEL}</span>
            <span className="text-xs text-text-muted">{ALLOWLIST_HINT}</span>
          </label>
          <textarea
            id="browser-allowlist"
            data-testid="browser-allowlist"
            value={draft}
            rows={4}
            spellCheck={false}
            onChange={(e) => setDraft(e.target.value)}
            className="rounded-md border border-border bg-bg px-2 py-1.5 font-mono text-xs text-text outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
          <div className="flex justify-end">
            <button
              type="button"
              data-testid="browser-allowlist-save"
              disabled={!dirty}
              onClick={saveList}
              className="rounded-md border border-border px-2.5 py-1 text-xs text-text hover:bg-surface-2 disabled:opacity-50"
            >
              {SAVE}
            </button>
          </div>
        </div>
      </details>
      {error === null ? null : (
        <div data-testid="settings-error" role="alert" className="px-4 py-2 text-xs text-danger">
          {error}
        </div>
      )}
    </Section>
  );
}

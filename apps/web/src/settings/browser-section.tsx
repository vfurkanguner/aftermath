import {
  BROWSER_ALLOWLIST_MAX,
  BROWSER_TAB_CAP_MAX,
  BROWSER_TAB_CAP_MIN,
  type BrowserPrefs,
  parseAllowlistEntry,
} from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SettingRow } from "@/components/ui/field";
import { Section } from "@/components/ui/section";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { call } from "@/data/connection";
import { RowNote } from "./row-note";
import { ManagedLabel, useLocked } from "./managed";
import { IS_MAC } from "@/lib/os";
import { BrowserSessionsSection } from "./browser-sessions-section";

/** Spec copy (2026-12-07 §1). */
const LABEL = "Let Claude use the browser";
const HINT =
  "In your own threads, Claude can open pages in the thread's Browser tab, read them, click, type and take screenshots. Off, the tab still works by hand.";
const ALLOWLIST_LABEL = "Agent allowlist";
const ALLOWLIST_HINT =
  "Empty: Claude may open any http(s) address. Otherwise only these hosts, one per line: localhost, *.example.com, 127.0.0.1:3000. Your own typing is never limited.";
const TABS_LABEL = "Browser tabs per thread";
const TABS_HINT =
  "The most browser tabs one thread keeps open, yours and Claude's. Hidden tabs are slowed down, and a tab unused for 30 minutes is unloaded until you show it again.";
const TABS_INVALID = `Enter a whole number from ${BROWSER_TAB_CAP_MIN} to ${BROWSER_TAB_CAP_MAX}.`;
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
  const browserLocked = useLocked("browser.claudeUsesBrowser");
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

  const storedCap = String(browser.tabCap);
  const [capDraft, setCapDraft] = useState(storedCap);
  const [capInvalid, setCapInvalid] = useState(false);
  useEffect(() => setCapDraft(storedCap), [storedCap]);
  const commitCap = (): void => {
    const n = Number(capDraft);
    if (!Number.isInteger(n) || n < BROWSER_TAB_CAP_MIN || n > BROWSER_TAB_CAP_MAX) {
      setCapInvalid(true);
      return;
    }
    setCapInvalid(false);
    if (n !== browser.tabCap) save({ ...browser, tabCap: n });
  };

  return (
    <>
      <Section data-testid="settings-browser" title="Browser">
        <SettingRow label={<ManagedLabel setting="browser.claudeUsesBrowser">{LABEL}</ManagedLabel>} hint={HINT}>
          <Switch
            disabled={browserLocked}
            data-testid="browser-toggle-claude"
            data-checked={browser.claudeUsesBrowser ? "true" : "false"}
            checked={browser.claudeUsesBrowser}
            onCheckedChange={(claudeUsesBrowser) => save({ ...browser, claudeUsesBrowser })}
          />
        </SettingRow>
        <SettingRow label={TABS_LABEL} hint={capInvalid ? TABS_INVALID : TABS_HINT}>
          <Input
            data-testid="browser-tab-cap"
            aria-label={TABS_LABEL}
            aria-invalid={capInvalid}
            inputMode="numeric"
            value={capDraft}
            onChange={(e) => setCapDraft(e.currentTarget.value)}
            onBlur={commitCap}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitCap();
            }}
            className="h-8 w-16 shrink-0 text-right"
          />
        </SettingRow>
        {error === null ? null : (
          <RowNote data-testid="settings-error" tone="danger">
            {error}
          </RowNote>
        )}
      </Section>
      {IS_MAC ? <BrowserSessionsSection browser={browser} /> : null}
      <Section title="Advanced">
        <details data-testid="browser-advanced" className="group">
          <summary className="flex min-h-13 cursor-pointer items-center px-4 py-3 text-ui-base text-text outline-none select-none focus-visible:ring-3 focus-visible:ring-ring/50">
            {ALLOWLIST_LABEL}
          </summary>
          <div className="flex flex-col gap-3 border-t border-border px-4 py-3">
            <p id="browser-allowlist-hint" className="text-ui-sm text-text-muted">
              {ALLOWLIST_HINT}
            </p>
            <Textarea
              data-testid="browser-allowlist"
              aria-label={ALLOWLIST_LABEL}
              aria-describedby="browser-allowlist-hint"
              value={draft}
              rows={4}
              spellCheck={false}
              onChange={(e) => setDraft(e.target.value)}
              className="font-mono text-ui-sm md:text-ui-sm"
            />
            <div className="flex justify-end">
              <Button data-testid="browser-allowlist-save" variant="secondary" size="sm" disabled={!dirty} onClick={saveList}>
                {SAVE}
              </Button>
            </div>
          </div>
        </details>
      </Section>
    </>
  );
}

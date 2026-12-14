import type { BrowserPrefs } from "@aftermath/contracts";
import { useMemo, useState } from "react";
import { BrandLogo } from "@/components/brand-logo";
import { Button } from "@/components/ui/button";
import { SettingRow } from "@/components/ui/field";
import { Section } from "@/components/ui/section";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Switch } from "@/components/ui/switch";
import { useWorkspace } from "@/data/store";
import {
  CHROME_IMPORT_COPY as COPY,
  chromeBridge,
  failureCopy,
  importProjectIds,
  openChromeImport,
  removeChromeImport,
  saveBrowserPrefs,
  setChromeImportStatus,
  useChromeImportStatus,
} from "@/side/browser/chrome-import-store";
import { ManagedLabel, useLocked } from "./managed";
import { RowNote } from "./row-note";

/*
 * Settings › Browser › Browser sessions (card 2026-12-14): the Chrome import's switch (a team may
 * lock it off), the last import (profile, cookie count, date) with Import / Refresh / Remove, and the
 * projects whose browsers get it. Only this Mac's own window has the import (it reads this Mac's
 * Chrome); elsewhere the section says so.
 */

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
const dateOf = (ms: number): string => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function BrowserSessionsSection({ browser }: { readonly browser: BrowserPrefs }) {
  const locked = useLocked("browser.chromeImport");
  const status = useChromeImportStatus();
  const workspace = useWorkspace();
  const projects = useMemo(() => (workspace?.projects ?? []).map((e) => ({ id: e.project.id, name: e.project.name })), [workspace]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const b = chromeBridge();
  const last = status.lastImport;
  const on = browser.chromeImport;

  const setOn = (next: boolean): void => {
    setError(null);
    void (async () => {
      if (!next && !(await removeChromeImport()) && last !== null) setError(COPY.removeFailed);
      if (!(await saveBrowserPrefs({ chromeImport: next }))) setError("Could not save the change. Try again.");
    })();
  };

  const refresh = (): void => {
    if (b === undefined || last === null) return;
    const ids = importProjectIds(browser, projects.map((p) => p.id));
    if (ids.length === 0) return;
    setBusy(true);
    setError(null);
    void b
      .run(last.profileDir, last.profileName, last.sites, ids)
      .then((r) => {
        if (r.ok) setChromeImportStatus(r.status);
        else setError(failureCopy(r.reason));
      })
      .finally(() => setBusy(false));
  };

  const remove = (): void => {
    setBusy(true);
    setError(null);
    void removeChromeImport()
      .then((ok) => {
        if (!ok) setError(COPY.removeFailed);
      })
      .finally(() => setBusy(false));
  };

  const chosen = browser.chromeImportProjects;
  const toggleProject = (id: string): void => {
    const list = chosen ?? [];
    void saveBrowserPrefs({ chromeImportProjects: list.includes(id) ? list.filter((p) => p !== id) : [...list, id] });
  };

  const summary =
    last === null
      ? COPY.never
      : `${last.profileName} · ${last.sites === null ? COPY.allSites.toLowerCase() : plural(last.sites.length, "site")} · ${plural(last.cookies, "cookie")} · ${dateOf(last.at)}`;

  return (
    <Section data-testid="settings-browser-sessions" title={COPY.sectionTitle}>
      <SettingRow label={<ManagedLabel setting="browser.chromeImport">{COPY.switchLabel}</ManagedLabel>} hint={COPY.switchHint}>
        <Switch
          disabled={locked || b === undefined}
          data-testid="chrome-import-toggle"
          data-checked={on ? "true" : "false"}
          checked={on}
          onCheckedChange={setOn}
        />
      </SettingRow>
      {b === undefined ? (
        <RowNote>The import reads this Mac's Chrome: it is available in this Mac's own Aftermath window.</RowNote>
      ) : (
        <>
          <SettingRow
            data-testid="chrome-import-status"
            data-imported={last === null ? "false" : "true"}
            label={
              <span className="inline-flex items-center gap-2">
                <BrandLogo id="chrome" size="sm" />
                {COPY.importLabel}
              </span>
            }
            hint={summary}
            aside={
              last === null ? (
                <Button data-testid="chrome-import-open" variant="secondary" size="sm" disabled={!on || busy} onClick={openChromeImport}>
                  {COPY.importButton}
                </Button>
              ) : (
                <>
                  <Button data-testid="chrome-import-refresh" variant="secondary" size="sm" disabled={!on || busy} onClick={refresh}>
                    {COPY.refresh}
                  </Button>
                  <Button data-testid="chrome-import-change" variant="secondary" size="sm" disabled={!on || busy} onClick={openChromeImport}>
                    {COPY.importButton}
                  </Button>
                  <Button data-testid="chrome-import-remove" variant="danger" size="sm" disabled={busy} onClick={remove}>
                    {COPY.remove}
                  </Button>
                </>
              )
            }
          />
          <SettingRow
            label={COPY.projectsLabel}
            hint={COPY.projectsHint}
            aside={
              <SegmentedControl
                aria-label={COPY.projectsLabel}
                value={chosen === null ? "all" : "chosen"}
                onValueChange={(v) => void saveBrowserPrefs({ chromeImportProjects: v === "all" ? null : (chosen ?? []) })}
              >
                <SegmentedControlItem value="all" data-testid="chrome-import-projects-all" disabled={!on}>
                  {COPY.allProjects}
                </SegmentedControlItem>
                <SegmentedControlItem value="chosen" data-testid="chrome-import-projects-chosen" disabled={!on}>
                  {COPY.chosenProjects}
                </SegmentedControlItem>
              </SegmentedControl>
            }
          />
          {chosen === null ? null : (
            <div data-testid="chrome-import-project-list" className="flex flex-col gap-1 border-t border-border px-4 py-3">
              {projects.map((p) => (
                <label key={p.id} className="flex items-center gap-2 text-ui-base text-text">
                  <input
                    type="checkbox"
                    data-testid="chrome-import-project"
                    data-project-id={p.id}
                    disabled={!on}
                    checked={chosen.includes(p.id)}
                    onChange={() => toggleProject(p.id)}
                  />
                  <span className="truncate">{p.name}</span>
                  {status.projects.includes(p.id) ? <span className="text-ui-sm text-text-muted">{COPY.marker}</span> : null}
                </label>
              ))}
            </div>
          )}
        </>
      )}
      {error === null ? null : (
        <RowNote data-testid="chrome-import-settings-error" tone="danger">
          {error}
        </RowNote>
      )}
    </Section>
  );
}

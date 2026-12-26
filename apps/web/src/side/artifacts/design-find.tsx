import type { Artifact, DesignFound } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { call } from "@/data/connection";
import type { DesignEdits } from "./design-edits";
import { FloatingPanel } from "./floating-panel";

/*
 * Find and replace: the words one reads in a design's screens, on every page. A result goes to its
 * screen. Replacing is one version of its own, so Undo takes it all back.
 */

const TYPING_MS = 200;

export function FindPanel({ artifact, version, old, edits, onScreen, onClose }: { artifact: Artifact; version: number; old: boolean; edits: DesignEdits; onScreen: (id: string) => void; onClose: () => void }) {
  const [text, setText] = useState("");
  const [to, setTo] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [found, setFound] = useState<readonly DesignFound[] | null>(null);
  const [busy, setBusy] = useState(false);
  const { id, updatedMs } = artifact;
  useEffect(() => {
    if (text.trim() === "") return setFound(null);
    let stale = false;
    const timer = window.setTimeout(() => {
      void call((c) => c.FindInDesign({ id, version, text, matchCase })).then((r) => {
        if (!stale) setFound(r.ok ? r.value : []);
      });
    }, TYPING_MS);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [id, version, updatedMs, text, matchCase]);
  const open = (found ?? []).filter((f) => !f.locked);
  const count = (found ?? []).reduce((n, f) => n + f.count, 0);
  const replace = async (screens?: string[]): Promise<void> => {
    if (busy) return;
    setBusy(true);
    await edits.edit([{ do: "replace", from: text, to, matchCase, ...(screens === undefined ? {} : { screens }) }]);
    setBusy(false);
  };
  return (
    <FloatingPanel title="Find and replace" testId="design-find" place="top" onClose={onClose}>
      <Input ref={(el) => void (el !== null && el.dataset["seen"] === undefined && ((el.dataset["seen"] = ""), el.focus()))} data-testid="design-find-text" aria-label="Find" placeholder="Find" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Escape" && onClose()} className="h-8 text-ui-base" />
      {old ? null : <Input data-testid="design-find-to" aria-label="Replace with" placeholder="Replace with" value={to} onChange={(e) => setTo(e.target.value)} onKeyDown={(e) => e.key === "Escape" && onClose()} className="h-8 text-ui-base" />}
      <label className="flex h-6 items-center gap-2 text-ui-sm text-text-muted">
        <Switch size="sm" checked={matchCase} onCheckedChange={setMatchCase} />
        Match capitals
      </label>
      {found === null ? null : (
        <>
          <p role="status" data-testid="design-find-count" className="text-ui-sm text-text-muted">
            {count === 0 ? "Not on any screen" : `${count} ${count === 1 ? "place" : "places"} on ${found.length} ${found.length === 1 ? "screen" : "screens"}`}
          </p>
          {found.length === 0 ? null : (
            <ul className="-mx-1.5 min-h-0 overflow-y-auto">
              {found.map((f) => (
                <li key={f.screen} data-testid="design-found" className="group flex items-center gap-1 rounded-md px-1.5 py-1 hover:bg-surface-2">
                  <button type="button" onClick={() => onScreen(f.screen)} className="min-w-0 flex-1 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    <span className="flex items-center gap-1 text-ui-base text-text">
                      <span className="truncate">{f.name}</span>
                      {f.locked ? <Icon name="lock" size="sm" className="shrink-0 text-text-muted" aria-label="Locked" /> : null}
                      <span className="text-text-muted tabular-nums">{f.count}</span>
                    </span>
                    <span className="block truncate text-ui-sm text-text-muted">{f.around}</span>
                  </button>
                  {old || f.locked || found.length < 2 ? null : (
                    <Button type="button" variant="ghost" size="xs" disabled={busy} aria-label={`Replace on ${f.name}`} onClick={() => void replace([f.screen])} className="shrink-0 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                      Replace
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {old || open.length === 0 ? null : (
            <Button type="button" size="xs" data-testid="design-replace" disabled={busy} onClick={() => void replace()} className="self-end">
              {to === "" ? "Remove everywhere" : "Replace everywhere"}
            </Button>
          )}
        </>
      )}
    </FloatingPanel>
  );
}

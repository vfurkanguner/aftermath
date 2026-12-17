import { type E2eScript, NOT_NOW_COPY, type TestSettings, USE_E2E_SCRIPT_COPY, useE2eScriptCopy } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { call } from "@/data/connection";
import { ownerOnlyCopy } from "@/data/owner-only-errors";

/** A refused answer that is not the owner-only refusal (offline, the database). */
export const E2E_SCRIPT_SAVE_FAILED_COPY = "Could not save the answer.";

/**
 * AFT-563: the script a project's banner offers: its first package.json e2e script, while the
 * project has no e2e (no config file, no E2E command) and the question was never answered.
 */
export const offeredScript = (s: TestSettings | null): E2eScript | null => {
  if (s === null || s.scriptAsked === true || s.detected !== null || s.e2eCommand !== "") return null;
  return s.scripts?.[0] ?? null;
};

/**
 * AFT-563: asked once per project, when its board opens: "Use `pnpm run e2e` as this project's
 * e2e?". Use sets the E2E command and folder; either answer is remembered (`e2eScriptAsked`).
 * Both are owner-only settings: a paired non-owner's answer is refused, and the banner says so
 * (it stays for the owner to answer).
 */
export function E2eScriptBanner({ projectId }: { projectId: string }) {
  const [script, setScript] = useState<E2eScript | null>(null);
  const [busy, setBusy] = useState(false);
  /** Why the answer was refused (a paired non-owner gets "Only the owner can do that."): the banner stays and says so. */
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setScript(null);
    setError(null);
    void call((c) => c.GetTestSettings({ projectId })).then((r) => {
      if (live && r.ok) setScript(offeredScript(r.value));
    });
    return () => {
      live = false;
    };
  }, [projectId]);
  if (script === null) return null;
  const answer = (use: boolean) => {
    setBusy(true);
    void call((c) =>
      c.SetTestSettings(
        use
          ? { projectId, e2eCommand: script.command, projectFolder: script.folder, e2eScriptAsked: true }
          : { projectId, e2eScriptAsked: true },
      ),
    ).then((r) => {
      setBusy(false);
      if (r.ok) setScript(null);
      else setError(ownerOnlyCopy(r.error) ?? E2E_SCRIPT_SAVE_FAILED_COPY);
    });
  };
  const question = useE2eScriptCopy(script.command);
  return (
    <section data-testid="e2e-script-banner" aria-label={question} className="px-4 pb-3">
      <div role="status" className="board-join-banner flex items-center gap-3.5 rounded-card py-3 pr-3 pl-3.5 text-text">
        <span data-testid="e2e-script-question" className="min-w-0 flex-1 truncate text-ui-base" title={question}>
          {question}
          {script.folder === "" ? null : <span className="text-text-muted"> ({script.folder})</span>}
        </span>
        {error === null ? null : (
          <span role="alert" data-testid="e2e-script-error" className="shrink-0 text-ui-sm text-danger">
            {error}
          </span>
        )}
        <Button type="button" variant="outline" size="compact" className="px-3" data-testid="e2e-script-not-now" disabled={busy} onClick={() => answer(false)}>
          {NOT_NOW_COPY}
        </Button>
        <Button type="button" size="compact" className="px-3.5" data-testid="e2e-script-use" disabled={busy} onClick={() => answer(true)}>
          {USE_E2E_SCRIPT_COPY}
        </Button>
      </div>
    </section>
  );
}

import { SCM_PR_POLL_MS, type ScmPr } from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
import { call } from "@/data/connection";
import { errorText } from "./scm-view";
import { canCreatePr, checksSummary, checksText, prStateText } from "./scm-part2-view";

/*
 * Git panel part 2 §S5: the current branch's pull request through `gh` (project checkout only).
 * Re-read every SCM_PR_POLL_MS while the panel is visible and whenever `nonce` changes (after a
 * push). A missing or signed-out `gh` is a quiet hint; nothing else in the panel waits for it.
 */

const BTN =
  "h-6 shrink-0 rounded border border-border px-2 text-[12px] text-text hover:bg-surface-2 disabled:cursor-default disabled:opacity-50";

const BUCKET_DOT: Record<string, string> = { pass: "bg-ok", success: "bg-ok", fail: "bg-danger", cancel: "bg-danger", pending: "bg-warn" };

export function PrCard({ projectId, visible, nonce, readOnly }: { projectId: string; visible: boolean; nonce: number; readOnly: boolean }) {
  const [pr, setPr] = useState<ScmPr | null>(null);
  const [form, setForm] = useState<{ title: string; body: string; base: string; draft: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await call((c) => c.ScmPrStatus({ projectId }));
    if (r.ok) setPr(r.value);
  }, [projectId]);

  useEffect(() => {
    if (!visible) return;
    void load();
    const id = setInterval(() => void load(), SCM_PR_POLL_MS);
    return () => clearInterval(id);
  }, [visible, load, nonce]);

  const openForm = async () => {
    setError(null);
    setBusy(true);
    const r = await call((c) => c.ScmPrDraft({ projectId }));
    setBusy(false);
    if (r.ok) setForm({ ...r.value, draft: false });
    else setError(errorText(r.error));
  };

  const create = async () => {
    if (form === null || !canCreatePr({ busy, readOnly, title: form.title })) return;
    setBusy(true);
    setError(null);
    const r = await call((c) => c.ScmPrCreate({ projectId, ...form }));
    setBusy(false);
    if (r.ok) {
      setForm(null);
      await load();
    } else setError(errorText(r.error));
  };

  if (pr === null || pr.state === "no-branch") return null;
  return (
    <div data-testid="scm-pr" data-state={pr.state} className="flex flex-col gap-1 rounded border border-border bg-surface px-2 py-1.5 text-[12px]">
      {pr.state === "unavailable" ? (
        <span data-testid="scm-pr-hint" className="text-text-muted">
          {pr.hint}
        </span>
      ) : null}
      {pr.state === "none" ? (
        form === null ? (
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-text-muted">
              {pr.isBase ? `No pull request (${pr.branch} is the base branch)` : pr.pushed ? `No pull request for ${pr.branch}` : `Push ${pr.branch} to open a pull request`}
            </span>
            {!pr.isBase ? (
              <button type="button" data-testid="scm-pr-new" className={BTN} disabled={busy || readOnly || !pr.pushed} onClick={() => void openForm()}>
                Create pull request
              </button>
            ) : null}
          </div>
        ) : (
          <div data-testid="scm-pr-form" className="flex flex-col gap-1">
            <input
              data-testid="scm-pr-title"
              aria-label="Pull request title"
              value={form.title}
              onChange={(e) => setForm({ ...form, title: e.target.value })}
              className="h-6 rounded border border-border bg-bg px-1 text-[12px]"
            />
            <textarea
              data-testid="scm-pr-body"
              aria-label="Pull request description"
              value={form.body}
              rows={5}
              onChange={(e) => setForm({ ...form, body: e.target.value })}
              className="resize-y rounded border border-border bg-bg px-1 py-0.5 font-mono text-[11px]"
            />
            <div className="flex items-center gap-2">
              <label className="flex items-center gap-1 text-text-muted">
                into
                <input
                  aria-label="Base branch"
                  value={form.base}
                  onChange={(e) => setForm({ ...form, base: e.target.value })}
                  className="h-5 w-24 rounded border border-border bg-bg px-1 font-mono text-[11px]"
                />
              </label>
              <label className="flex items-center gap-1 text-text-muted">
                <input type="checkbox" checked={form.draft} onChange={(e) => setForm({ ...form, draft: e.target.checked })} />
                Draft
              </label>
              <span className="ml-auto flex gap-1">
                <button type="button" className={BTN} disabled={busy} onClick={() => setForm(null)}>
                  Cancel
                </button>
                <button type="button" data-testid="scm-pr-create" className={BTN} disabled={!canCreatePr({ busy, readOnly, title: form.title })}
                  title={readOnly ? "The panel is read-only right now" : undefined}
                  onClick={() => void create()}
                >
                  {busy ? "Creating…" : "Create"}
                </button>
              </span>
            </div>
          </div>
        )
      ) : null}
      {pr.state === "pr" ? (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <a data-testid="scm-pr-link" href={pr.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate hover:underline">
              #{pr.number} {pr.title}
            </a>
            <span data-testid="scm-pr-state" className="shrink-0 text-text-muted">
              {prStateText(pr)}
            </span>
            <span data-testid="scm-pr-checks" className="shrink-0 text-text-muted">
              {checksText(checksSummary(pr))}
            </span>
          </div>
          {pr.checks.length > 0 ? (
            <ul className="flex flex-col gap-0.5">
              {pr.checks.map((c) => (
                <li key={`${c.workflow}/${c.name}`} data-testid="scm-pr-check" data-bucket={c.bucket} className="flex items-center gap-1.5 text-[11px]">
                  <span className={`size-1.5 shrink-0 rounded-full ${BUCKET_DOT[c.bucket] ?? "bg-text-muted"}`} />
                  {c.link !== "" ? (
                    <a href={c.link} target="_blank" rel="noreferrer" className="min-w-0 truncate hover:underline">
                      {c.workflow !== "" ? `${c.workflow} / ` : ""}
                      {c.name}
                    </a>
                  ) : (
                    <span className="min-w-0 truncate">{c.name}</span>
                  )}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {error !== null ? (
        <span data-testid="scm-pr-error" className="whitespace-pre-wrap text-danger">
          {error}
        </span>
      ) : null}
    </div>
  );
}

import { useEffect, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { FieldError } from "@/board/settings/rows";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { type CallResult, call } from "@/data/connection";
import { errorText } from "@/scm/scm-view";
import { REPO_CARD } from "./repo-row";

/* "Open pull requests": one in each repository the thread changed, in the order they merge. */

type Plan = CallResult<{ readonly title: string; readonly together: boolean; readonly repos: ReadonlyArray<{ readonly id: string; readonly name: string }> }, unknown>;

function OpenPullsDialog({ threadId, onClose }: { threadId: string; onClose: () => void }) {
  const [plan, setPlan] = useState<Plan | null>(null);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void call((c) => c.PlanThreadPulls({ threadId })).then((r) => {
      if (!live) return;
      setPlan(r);
      if (r.ok) setTitle(r.value.title);
      else setError(errorText(r.error));
    });
    return () => {
      live = false;
    };
  }, [threadId]);
  const repos = plan?.ok === true ? plan.value.repos : [];
  const together = plan?.ok === true && plan.value.together;
  const n = repos.length;
  const ready = !busy && n > 0 && title.trim() !== "";
  const open = (): void => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    void call((c) => c.OpenThreadPulls({ threadId, title: title.trim() })).then((r) => {
      setBusy(false);
      if (r.ok) onClose();
      else setError(errorText(r.error));
    });
  };
  return (
    <ConfirmDialog
      open
      title={n > 1 ? `Open ${n} pull requests` : "Open a pull request"}
      description={
        plan === null
          ? "Looking at what changed."
          : n === 0
            ? "Everything this thread changed is in a pull request already."
            : n === 1
              ? `Only ${repos[0]!.name} changed.`
              : together
                ? `They merge together once ${n === 2 ? "both" : "all"} pass.`
                : "Each one merges by itself, on GitHub."
      }
      confirmLabel={busy ? "Opening" : n > 1 ? (n === 2 ? "Open both" : `Open all ${n}`) : "Open"}
      busy={!ready}
      testId="open-pulls"
      onConfirm={open}
      onCancel={() => {
        // They open even so: the thread shows them when they are.
        onClose();
      }}
    >
      {plan === null ? (
        <Spinner className="size-4 text-text-muted" />
      ) : n === 0 && error === null ? null : (
        <div className="flex flex-col gap-3">
          {n === 0 ? null : (
            <Input
              autoFocus
              aria-label="Title"
              data-testid="open-pulls-title"
              value={title}
              maxLength={256}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) open();
              }}
              className="h-9"
            />
          )}
          {n < 2 ? null : (
            <ol className={REPO_CARD}>
              {repos.map((r, i) => (
                <li key={r.id} data-testid="open-pulls-repo" data-repo={r.name} className="flex min-h-14 shrink-0 items-center gap-3 px-3.5 py-2">
                  {together ? (
                    <span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center rounded-full bg-s3-fill text-ui-sm text-text">
                      {i + 1}
                    </span>
                  ) : null}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-ui-base font-medium text-text">{r.name}</span>
                    {together ? <span className="block text-ui-sm text-text-muted">{i === 0 ? "Merges first" : "Merges right after"}</span> : null}
                  </span>
                </li>
              ))}
            </ol>
          )}
          <FieldError error={error} testId="open-pulls-error" />
        </div>
      )}
    </ConfirmDialog>
  );
}

export function OpenPulls({ threadId, count }: { threadId: string; count: number }) {
  const [asking, setAsking] = useState(false);
  return (
    <>
      <Button data-testid="turn-open-pulls" variant="primary" size="sm" onClick={() => setAsking(true)}>
        {count === 1 ? "Open pull request" : "Open pull requests"}
      </Button>
      {asking ? <OpenPullsDialog threadId={threadId} onClose={() => setAsking(false)} /> : null}
    </>
  );
}

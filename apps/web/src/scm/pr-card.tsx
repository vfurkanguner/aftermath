import { SCM_PR_POLL_MS, type ScmPr } from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardBody, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Field } from "@/components/ui/field";
import { Icon, type IconName } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { Spinner } from "@/components/ui/spinner";
import { StatusBadge } from "@/components/ui/status";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import type { Hue } from "@/components/ui/hue";
import { TintedIcon } from "@/components/ui/tinted-icon";
import { call } from "@/data/connection";
import { errorText } from "./scm-view";
import { canCreatePr, type CheckOutcome, checkOutcome, checksSummary, checksText, prStateText, prStateTone } from "./scm-part2-view";

/*
 * Git panel part 2 §S5, UI 2: the current branch's pull request through `gh` (project checkout
 * only), the panel's "Pull request" view. A `Card` with the PR's state, its checks as a list with
 * status icons, and Open on GitHub. Re-read every SCM_PR_POLL_MS while shown and whenever `nonce`
 * changes (after a push). A missing or signed-out `gh` is a quiet hint; nothing else waits for it.
 */

/** UI 11: the PR's icon tile by state: open blue, approved and merged green, changes requested amber, closed red, draft violet. */
const PR_HUE: Readonly<Record<ReturnType<typeof prStateTone>, Hue>> = {
  info: "blue",
  success: "green",
  warning: "amber",
  danger: "red",
  neutral: "violet",
};

const CHECK_ICON: Readonly<Record<CheckOutcome, { readonly icon: IconName; readonly className: string; readonly label: string }>> = {
  pass: { icon: "success", className: "text-status-success", label: "Passed" },
  fail: { icon: "failed", className: "text-status-danger", label: "Failed" },
  pending: { icon: "todo", className: "text-status-warning", label: "Running" },
  skipped: { icon: "skipped", className: "text-status-neutral", label: "Skipped" },
};

export function PrCard({ projectId, visible, nonce, readOnly }: { projectId: string; visible: boolean; nonce: number; readOnly: boolean }) {
  const [pr, setPr] = useState<ScmPr | null>(null);
  const [form, setForm] = useState<{ title: string; body: string; base: string; draft: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The last status read failed (disconnected, a server error): shown instead of a spinner. */
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await call((c) => c.ScmPrStatus({ projectId }));
    if (r.ok) {
      setPr(r.value);
      setLoadError(null);
    } else setLoadError(errorText(r.error));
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

  const errorLine =
    error !== null ? (
      <p data-testid="scm-pr-error" role="alert" className="whitespace-pre-wrap text-ui-sm text-status-danger">
        {error}
      </p>
    ) : null;

  if (pr === null && loadError !== null) {
    return (
      <EmptyState
        data-testid="scm-pr"
        data-state="load-failed"
        illustration="error"
        title="Could not read the pull request"
        description={
          <span data-testid="scm-pr-load-error" className="whitespace-pre-wrap">
            {loadError}
          </span>
        }
        action={
          <Button data-testid="scm-pr-retry" variant="outline" size="sm" onClick={() => void load()}>
            Try again
          </Button>
        }
      />
    );
  }
  if (pr === null) {
    return (
      <div data-testid="scm-pr" data-state="loading" className="flex justify-center p-6 text-text-muted">
        <Spinner />
      </div>
    );
  }
  if (pr.state === "no-branch") {
    return (
      <EmptyState
        data-testid="scm-pr"
        data-state={pr.state}
        icon="pullRequest"
        title="No branch checked out"
        description="Switch to a branch to see or open its pull request."
      />
    );
  }
  if (pr.state === "unavailable") {
    return (
      <EmptyState
        data-testid="scm-pr"
        data-state={pr.state}
        icon="pullRequest"
        title="Pull requests are unavailable"
        description={<span data-testid="scm-pr-hint">{pr.hint}</span>}
      />
    );
  }
  if (pr.state === "none") {
    // On the base branch there is no pull request to show or open: the Pull requests tab's own
    // list and its empty state say everything, so this card shows nothing (no second empty state).
    if (form === null && pr.isBase) return errorLine;
    if (form === null) {
      return (
        <div data-testid="scm-pr" data-state={pr.state}>
          <EmptyState
            icon="newPullRequest"
            title={pr.isBase ? "No pull request" : `No pull request for ${pr.branch}`}
            description={
              pr.isBase ? `${pr.branch} is the base branch.` : pr.pushed ? `Open one into ${pr.base}.` : `Push ${pr.branch} to open a pull request.`
            }
            action={
              !pr.isBase ? (
                <Button type="button" size="sm" data-testid="scm-pr-new" disabled={busy || readOnly || !pr.pushed} onClick={() => void openForm()}>
                  <Icon name="newPullRequest" size="sm" />
                  Create pull request
                </Button>
              ) : undefined
            }
          />
          {errorLine}
        </div>
      );
    }
    return (
      <Card data-testid="scm-pr" data-state={pr.state}>
        <CardHeader>
          <TintedIcon name="newPullRequest" hue="blue" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <CardTitle>New pull request</CardTitle>
            <CardDescription>
              {pr.branch} into {form.base || pr.base}
            </CardDescription>
          </div>
        </CardHeader>
        <CardBody data-testid="scm-pr-form">
          <Field label="Title">
            <Input data-testid="scm-pr-title" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} className="h-8 text-ui-base" />
          </Field>
          <Field label="Description">
            <Textarea
              data-testid="scm-pr-body"
              value={form.body}
              rows={6}
              onChange={(e) => setForm({ ...form, body: e.target.value })}
              className="font-mono text-ui-sm"
            />
          </Field>
          <div className="flex items-end gap-4">
            <Field label="Base branch" className="flex-1">
              <Input value={form.base} onChange={(e) => setForm({ ...form, base: e.target.value })} className="h-8 font-mono text-ui-base" />
            </Field>
            <label className="flex h-8 items-center gap-2 text-ui-base text-text">
              <Switch checked={form.draft} onCheckedChange={(draft) => setForm({ ...form, draft })} aria-label="Draft" />
              Draft
            </label>
          </div>
          {errorLine}
        </CardBody>
        <CardFooter>
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => setForm(null)}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="scm-pr-create"
            disabled={!canCreatePr({ busy, readOnly, title: form.title })}
            title={readOnly ? "The panel is read-only right now" : undefined}
            onClick={() => void create()}
          >
            {busy ? "Creating…" : "Create"}
          </Button>
        </CardFooter>
      </Card>
    );
  }

  const summary = checksSummary(pr);
  return (
    <Card data-testid="scm-pr" data-state={pr.state}>
      <CardHeader>
        <TintedIcon data-testid="scm-pr-icon" name={pr.prState === "MERGED" ? "merge" : "pullRequest"} hue={PR_HUE[prStateTone(pr)]} />
        <div className="flex min-w-0 flex-col gap-0.5">
          <CardTitle className="truncate">
            <a data-testid="scm-pr-link" href={pr.url} target="_blank" rel="noreferrer" className="hover:underline">
              #{pr.number} {pr.title}
            </a>
          </CardTitle>
          <CardDescription className="truncate font-mono">
            {pr.branch} → {pr.baseRefName}
          </CardDescription>
        </div>
        <CardAction>
          <StatusBadge data-testid="scm-pr-state" tone={prStateTone(pr)}>
            {prStateText(pr)}
          </StatusBadge>
        </CardAction>
      </CardHeader>
      <CardBody>
        <div className="flex items-center justify-between gap-2">
          <span className="text-ui-sm font-medium text-text">Checks</span>
          <span className="flex items-center gap-1.5">
            {pr.checks.length > 0 ? (
              <Icon
                name={CHECK_ICON[summary.fail > 0 ? "fail" : summary.pending > 0 ? "pending" : "pass"].icon}
                size="sm"
                className={CHECK_ICON[summary.fail > 0 ? "fail" : summary.pending > 0 ? "pending" : "pass"].className}
              />
            ) : null}
            <span
              data-testid="scm-pr-checks"
              className={summary.fail > 0 ? "text-ui-sm text-status-danger" : summary.pending > 0 ? "text-ui-sm text-status-warning" : "text-ui-sm text-text-muted"}
            >
              {checksText(summary)}
            </span>
          </span>
        </div>
        {pr.checks.length > 0 ? (
          <ul className="-mx-3 flex flex-col">
            {pr.checks.map((c) => {
              const outcome = CHECK_ICON[checkOutcome(c.bucket)];
              const name = `${c.workflow !== "" ? `${c.workflow} / ` : ""}${c.name}`;
              const icon = <Icon name={outcome.icon} label={outcome.label} className={outcome.className} />;
              return (
                <li key={`${c.workflow}/${c.name}`} data-testid="scm-pr-check" data-bucket={c.bucket}>
                  {c.link !== "" ? (
                    <ListItem asChild icon={icon} title={name} trailing={<Icon name="external" size="sm" />} className="py-1.5">
                      <a href={c.link} target="_blank" rel="noreferrer" />
                    </ListItem>
                  ) : (
                    <ListItem icon={icon} title={name} className="py-1.5" />
                  )}
                </li>
              );
            })}
          </ul>
        ) : null}
      </CardBody>
      <CardFooter>
        <Button asChild size="sm" variant="secondary">
          <a data-testid="scm-pr-open" href={pr.url} target="_blank" rel="noreferrer">
            <Icon name="external" size="sm" />
            Open on GitHub
          </a>
        </Button>
      </CardFooter>
    </Card>
  );
}

import { SCM_PR_BODY_MAX, SCM_PR_TITLE_MAX, type ScmPrStart } from "@aftermath/contracts";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Combobox } from "@/components/ui/combobox";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { ConnectForgeButton } from "@/settings/connect-forge";
import { personName } from "./git-pr-view";
import { FILLED } from "./git-ui";
import { errorText } from "./scm-view";

/*
 * "New pull request": from which branch into which, a title and a description (or "Write it for
 * me", from the branch's commits and diff), who reviews it, and whether it is a draft. Nothing
 * leaves this Mac before "Push and open", which pushes the branch (never forced) and opens it.
 */

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const FIELD = "rounded-lg bg-transparent px-3 text-ui-row text-text shadow-outline outline-none placeholder:text-s3-muted focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-60 dark:bg-transparent";

export function GitNewPullRequest({
  projectId,
  branch,
  onCancel,
  onOpen,
  onPushed,
}: {
  readonly projectId: string;
  readonly branch: string | null;
  readonly onCancel: () => void;
  /** Shows a pull request's page (the new one, or the one this branch already has). */
  readonly onOpen: (number: number) => void;
  readonly onPushed: () => void;
}) {
  const [start, setStart] = useState<ScmPrStart | null>(null);
  const [want, setWant] = useState<{ readonly head?: string; readonly base?: string }>(branch === null ? {} : { head: branch });
  const [error, setError] = useState<string | null>(null);
  /** null until the owner types one: the newest commit's subject shows meanwhile. */
  const [typed, setTyped] = useState<string | null>(null);
  const [body, setBody] = useState("");
  const [reviewers, setReviewers] = useState<ReadonlyArray<string>>([]);
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState<"write" | "open" | "read" | null>("read");
  const [replacing, setReplacing] = useState<{ readonly title: string; readonly body: string } | null>(null);
  const ids = useId();
  const asked = useRef(0);

  const read = useCallback(async () => {
    const seq = ++asked.current;
    setBusy("read");
    const r = await call((c) => c.ScmPrStart({ projectId, ...want }));
    if (seq !== asked.current) return;
    setBusy(null);
    if (r.ok) {
      setStart(r.value);
      setError(null);
    } else setError(errorText(r.error));
  }, [projectId, want]);
  useEffect(() => {
    void read();
  }, [read]);

  const title = typed ?? start?.subject ?? "";
  // Kept as it is when the draft lands: text typed meanwhile is not lost.
  const text = useRef({ typed, body });
  text.current = { typed, body };
  const people = start?.people ?? [];
  const nameOf = (login: string) => {
    const p = people.find((x) => x.login === login);
    return p === undefined ? login : personName(p);
  };
  const write = async () => {
    if (start === null) return;
    setBusy("write");
    setError(null);
    const r = await call((c) => c.ScmPrDraftText({ projectId, head: start.head, base: start.base }));
    setBusy(null);
    if (!r.ok) {
      setError(errorText(r.error));
      return;
    }
    const mine = (text.current.typed ?? "").trim() !== "" || text.current.body.trim() !== "";
    if (mine) setReplacing(r.value);
    else {
      setTyped(r.value.title);
      setBody(r.value.body);
    }
  };
  const open = async () => {
    if (start === null) return;
    setBusy("open");
    setError(null);
    const r = await call((c) => c.ScmPrCreate({ projectId, head: start.head, base: start.base, title: title.trim(), body, reviewers: [...reviewers], draft }));
    setBusy(null);
    onPushed();
    if (r.ok) onOpen(r.value.number);
    else setError(errorText(r.error));
  };
  const same = start !== null && start.head === start.base;
  const nothing = start !== null && start.commits === 0;
  const blocked = start === null || start.hint !== undefined || start.existing !== undefined || same || nothing;

  return (
    <div data-testid="new-pull-request" data-busy={busy ?? undefined} className="min-h-0 flex-1 overflow-auto">
      <form
        className="mx-auto flex max-w-170 flex-col px-7 py-6.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (!blocked && busy === null && title.trim() !== "") void open();
        }}
      >
        <div className="flex items-center gap-3">
          <h2 className="flex-1 text-ui-page font-semibold text-text">New pull request</h2>
          <Button type="button" variant="ghost" size="compact" className={cn("px-2.5 text-ui-sm", FILLED)} data-testid="new-pull-request-write" disabled={start === null || same || nothing || busy !== null} onClick={() => void write()}>
            {busy === "write" ? <Spinner className="size-icon-sm" /> : <Icon name="ai" size="sm" />}
            {busy === "write" ? "Writing…" : "Write it for me"}
          </Button>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2.5 text-ui-base text-s3-muted">
          <BranchPick label="From branch" testId="new-pull-request-head" value={start?.head ?? want.head ?? ""} options={start?.heads ?? []} disabled={busy === "open"} onPick={(head) => setWant({ head, ...(start === null ? {} : { base: start.base }) })} />
          into
          <BranchPick label="Into branch" testId="new-pull-request-base" value={start?.base ?? ""} options={start?.bases ?? []} disabled={busy === "open"} onPick={(base) => setWant({ base, ...(start === null ? {} : { head: start.head }) })} />
          <span className="flex-1" />
          <span data-testid="new-pull-request-size" className="text-ui-sm">
            {start === null ? "" : `${plural(start.commits, "commit")}, ${plural(start.files, "file")}`}
          </span>
        </div>

        {start?.hint !== undefined ? (
          <div role="alert" data-testid="new-pull-request-hint" className="mt-4 flex items-center gap-3 text-ui-sm text-status-warning">
            {start.hint}
            {start.connect === undefined ? null : <ConnectForgeButton place={start.connect} variant="secondary" size="xs" onConnected={() => void read()} />}
          </div>
        ) : start?.existing !== undefined ? (
          <p data-testid="new-pull-request-existing" className="mt-4 flex items-center gap-2 text-ui-sm text-s3-muted">
            This branch already has a pull request.
            <Button type="button" variant="ghost" size="xs" className={cn("px-2.5 text-ui-sm", FILLED)} onClick={() => start.existing !== undefined && onOpen(start.existing)}>
              Open #{start.existing}
            </Button>
          </p>
        ) : same || nothing ? (
          <p data-testid="new-pull-request-nothing" className="mt-4 text-ui-sm text-s3-muted">
            {same ? "Pick two different branches." : `${start.head} has no commits that ${start.base} does not have.`}
          </p>
        ) : null}

        <label htmlFor={`${ids}-title`} className="mt-5 mb-2 text-ui-sm text-s3-muted">
          Title
        </label>
        <input id={`${ids}-title`} data-testid="new-pull-request-title" value={title} maxLength={SCM_PR_TITLE_MAX} disabled={busy === "open"} onChange={(e) => setTyped(e.target.value)} className={`h-9.5 ${FIELD}`} />
        <label htmlFor={`${ids}-body`} className="mt-4.5 mb-2 text-ui-sm text-s3-muted">
          Description
        </label>
        <Textarea
          id={`${ids}-body`}
          data-testid="new-pull-request-body"
          value={body}
          maxLength={SCM_PR_BODY_MAX}
          disabled={busy === "open"}
          onChange={(e) => setBody(e.target.value)}
          className={`field-sizing-content max-h-96 min-h-32.5 resize-y border-0 py-2.5 leading-5.25 ${FIELD}`}
        />
        <span id={`${ids}-reviewers`} className="mt-4.5 mb-2 text-ui-sm text-s3-muted">
          Reviewers
        </span>
        <div role="group" aria-labelledby={`${ids}-reviewers`} className="flex flex-wrap items-center gap-2">
          {reviewers.map((login) => (
            <span key={login} data-testid="new-pull-request-reviewer" data-login={login} className="inline-flex h-8 items-center gap-1 rounded-md bg-s3-fill pr-1 pl-2.5 text-ui-base text-text">
              {nameOf(login)}
              <Button type="button" variant="quiet" size="icon-xs" aria-label={`Remove ${nameOf(login)}`} disabled={busy === "open"} onClick={() => setReviewers((r) => r.filter((x) => x !== login))}>
                <Icon name="close" size="sm" />
              </Button>
            </span>
          ))}
          <Combobox
            aria-label="Add a reviewer"
            align="start"
            contentClassName="w-72"
            searchPlaceholder="Find a person…"
            emptyText={start?.people === undefined ? `Type a ${start?.place ?? "GitHub"} user name` : "Nobody else can review"}
            value={null}
            onValueChange={(login) => setReviewers((r) => (r.includes(login) ? r : [...r, login]))}
            {...(start?.people === undefined ? { onCreate: (login: string) => setReviewers((r) => (r.includes(login.trim()) ? r : [...r, login.trim()])), createLabel: (q: string) => `Ask ${q}` } : {})}
            trigger={
              <Button type="button" variant="quiet" data-testid="new-pull-request-add-reviewer" disabled={start === null || busy === "open"} className="h-8 rounded-md px-2.5 text-ui-base font-medium">
                <Icon name="add" size="sm" />
                Add
              </Button>
            }
            options={people
              .filter((p) => !reviewers.includes(p.login))
              .map((p) => ({ value: p.login, label: personName(p), keywords: [p.login], meta: p.name === "" ? undefined : p.login, testId: "new-pull-request-person", data: { "data-login": p.login } }))}
          />
        </div>

        {error !== null ? (
          <p role="alert" data-testid="new-pull-request-error" className="mt-4 text-ui-sm break-words whitespace-pre-wrap text-status-danger">
            {error}
          </p>
        ) : null}
        <div className="mt-6.5 flex flex-wrap items-center gap-2 border-t border-sidebar-line pt-4.5">
          <label className="flex items-center gap-2.5 text-ui-base text-text">
            <Checkbox data-testid="new-pull-request-draft" checked={draft} disabled={busy === "open"} onChange={(e) => setDraft(e.target.checked)} />
            Open as a draft
          </label>
          <span className="flex-1" />
          <Button type="button" variant="quiet" className="h-8.5 rounded-md px-3.5 text-ui-sm" disabled={busy === "open"} onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" data-testid="new-pull-request-open" className="h-8.5 rounded-md px-3.5 text-ui-sm" disabled={blocked || busy !== null || title.trim() === ""}>
            {busy === "open" ? <Spinner className="size-icon-sm" /> : null}
            {busy === "open" ? "Opening…" : "Push and open"}
          </Button>
        </div>
      </form>
      <ConfirmDialog
        open={replacing !== null}
        title="Replace your text?"
        description={replacing?.title ?? ""}
        confirmLabel="Replace"
        testId="new-pull-request-replace"
        onConfirm={() => {
          if (replacing !== null) {
            setTyped(replacing.title);
            setBody(replacing.body);
          }
          setReplacing(null);
        }}
        onCancel={() => setReplacing(null)}
      />
    </div>
  );
}

function BranchPick({
  label,
  testId,
  value,
  options,
  disabled,
  onPick,
}: {
  readonly label: string;
  readonly testId: string;
  readonly value: string;
  readonly options: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onPick: (branch: string) => void;
}) {
  return (
    <Combobox
      aria-label={label}
      align="start"
      contentClassName="w-72"
      searchPlaceholder="Find a branch…"
      emptyText="No branches"
      value={value}
      onValueChange={onPick}
      disabled={disabled}
      trigger={
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid={testId}
          aria-label={`${label}: ${value}`}
          disabled={disabled}
          className="max-w-64 shrink gap-2 rounded-lg px-2.75 font-mono text-ui-sm font-normal has-[>svg]:px-2.75"
        >
          <span className="min-w-0 truncate">{value === "" ? "…" : value}</span>
          <Icon name="chevronDown" size="sm" className="text-s3-muted" />
        </Button>
      }
      options={options.map((b) => ({ value: b, label: b, data: { "data-branch": b } }))}
    />
  );
}

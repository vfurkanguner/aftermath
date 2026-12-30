import { type DiffFile, SCM_PR_POLL_MS, type ScmMergeMethod, type ScmPrDetail } from "@aftermath/contracts";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { call } from "@/data/connection";
import { useNow } from "@/lib/use-now";
import { cn } from "@/lib/utils";
import { RichMarkdown } from "@/markdown/rich-markdown";
import { FileDiffBody } from "@/review/file-diff";
import { Counts, HeadButton, PathText } from "./git-diff-head";
import { ChangeLetter } from "./git-file";
import { failedChecks, fixPrompt, MERGE_LABEL, mergeOff, personName, reviewPrompt, statusRows } from "./git-pr-view";
import { copyText, GitRowMenu } from "./git-row-menu";
import { openOn } from "./place-words";
import { changeOfDiffStatus } from "./git-status";
import { BarButton, FILLED, GitNote, Initial, ToneMark } from "./git-ui";
import { errorText, whenIso } from "./scm-view";
import { useAskClaude } from "./use-claude";

/*
 * One pull request, in the Git page: what was said, its files and commits, and a card with what the
 * merge waits for. The card's buttons are the next step: merge (only on the click, and only the
 * commit shown here), or, once a check failed, its log, "Run again" and "Let Claude fix it".
 */

type Tab = "talk" | "files" | "commits";
type Notice = { readonly kind: "ok" | "error"; readonly text: string };
/** The logs of at most this many failed checks are read. */
const LOGS_MAX = 5;

export function GitPullRequestPage({ projectId, number, visible, onBack }: { readonly projectId: string; readonly number: number; readonly visible: boolean; readonly onBack: () => void }) {
  const [pr, setPr] = useState<ScmPrDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("talk");
  const [deleteBranch, setDeleteBranch] = useState(true);
  /** The failed checks' log, once asked for. */
  const [log, setLog] = useState<string | null>(null);
  const askClaude = useAskClaude(projectId);
  const now = useNow();

  const load = useCallback(async () => {
    const r = await call((c) => c.ScmPrView({ projectId, number }));
    if (r.ok) {
      setPr(r.value);
      setError(null);
    } else setError(errorText(r.error));
  }, [projectId, number]);
  useEffect(() => {
    if (!visible) return;
    void load();
    const id = setInterval(() => void load(), SCM_PR_POLL_MS);
    return () => clearInterval(id);
  }, [load, visible]);

  const act = async (label: string, run: () => Promise<Notice | null>) => {
    setBusy(label);
    setNotice(null);
    try {
      setNotice(await run());
    } finally {
      setBusy(null);
    }
  };
  const failed = pr === null ? [] : failedChecks(pr);
  const runs = [...new Set(failed.flatMap((c) => (c.runId === undefined ? [] : [c.runId])))];
  const readLog = async (): Promise<{ readonly text: string; readonly error: string | null }> => {
    const parts: string[] = [];
    let why: string | null = null;
    for (const c of failed.filter((x) => x.runId !== undefined).slice(0, LOGS_MAX)) {
      const { runId = "", jobId } = c;
      const r = await call((x) => x.ScmPrCheckLog({ projectId, runId, ...(jobId === undefined ? {} : { jobId }) }));
      if (r.ok) parts.push(failed.length === 1 ? r.value.log : `${c.name}\n\n${r.value.log}`);
      else why = errorText(r.error);
    }
    return { text: parts.join("\n\n\n"), error: why };
  };
  const showLog = () => {
    if (log !== null) {
      setLog(null);
      return;
    }
    void act("log", async () => {
      const r = await readLog();
      if (r.text === "") return { kind: "error", text: r.error ?? "The log is empty" };
      setLog(r.text);
      return null;
    });
  };
  const rerun = () =>
    void act("rerun", async () => {
      const r = await call((c) => c.ScmPrRerun({ projectId, runIds: runs }));
      if (r.ok) await load();
      return r.ok ? { kind: "ok", text: r.value.message } : { kind: "error", text: errorText(r.error) };
    });
  const fix = () =>
    void act("fix", async () => {
      if (pr === null || askClaude === null) return null;
      await askClaude(fixPrompt(pr, failed, log ?? (await readLog()).text));
      return null;
    });
  const merge = (method: ScmMergeMethod) =>
    void act("merge", async () => {
      if (pr === null) return null;
      const r = await call((c) => c.ScmPrMerge({ projectId, number, headSha: pr.headSha, method, deleteBranch: deleteBranch && !pr.fork }));
      await load();
      return r.ok ? { kind: "ok", text: r.value.message } : { kind: "error", text: errorText(r.error) };
    });

  return (
    <div data-testid="pull-request" data-number={number} data-state={pr?.prState.toLowerCase()} className="min-h-0 flex-1 overflow-auto">
      <div className="mx-auto flex max-w-195 flex-col px-7 py-4.5">
        <Button
          type="button"
          variant="quiet"
          data-testid="pull-request-back"
          onClick={onBack}
          className="-ml-0.5 h-auto w-fit gap-1.5 rounded-sm p-0 text-ui-sm font-normal hover:bg-transparent has-[>svg]:px-0"
        >
          <Icon name="arrowLeft" size="sm" />
          Pull requests
        </Button>
        {error !== null ? (
          <p role="alert" data-testid="pull-request-error" className="mt-3 text-ui-sm text-status-danger">
            Could not read the pull request: {error}
          </p>
        ) : null}
        {pr === null ? (
          error === null ? (
            <div className="flex justify-center py-16">
              <Spinner />
            </div>
          ) : null
        ) : (
          <>
            <div className="mt-3 flex flex-wrap items-start gap-x-3 gap-y-2">
              <div className="min-w-60 flex-1">
                <h2 className="text-ui-page font-semibold break-words text-text">
                  {pr.title}
                  <span className="ml-2 font-normal text-s3-muted">#{pr.number}</span>
                </h2>
                <p className="mt-1.5 text-ui-base text-s3-muted">
                  {pr.byAgent ? `An agent for ${personName(pr)}` : personName(pr)} {pr.prState === "MERGED" ? "merged" : "wants to merge"} <span className="font-mono text-ui-sm text-text">{pr.head}</span> into{" "}
                  <span className="font-mono text-ui-sm text-text">{pr.base}</span>
                </p>
              </div>
              <span className="flex shrink-0 items-center gap-0.5">
                {askClaude === null ? null : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="compact"
                    className={cn("px-2.5 text-ui-sm", FILLED)}
                    data-testid="pull-request-review"
                    disabled={busy !== null}
                    onClick={() =>
                      void act("review", async () => {
                        await askClaude(reviewPrompt(pr));
                        return null;
                      })
                    }
                  >
                    {busy === "review" ? <Spinner className="size-icon-sm" /> : <Icon name="ai" size="sm" />}
                    Review with Claude
                  </Button>
                )}
                <Button asChild variant="quiet" size="icon-compact">
                  <a href={pr.url} target="_blank" rel="noreferrer" aria-label={openOn(pr.url)} title={openOn(pr.url)} data-testid="pull-request-github">
                    <Icon name="external" size="sm" />
                  </a>
                </Button>
                <GitRowMenu label="More" data-testid="pull-request-more">
                  <DropdownMenuItem onSelect={() => copyText(pr.url)}>
                    <Icon name="link" size="sm" />
                    Copy link
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => copyText(pr.head)}>
                    <Icon name="branch" size="sm" />
                    Copy branch name
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => void load()}>
                    <Icon name="refresh" size="sm" />
                    Read again
                  </DropdownMenuItem>
                </GitRowMenu>
              </span>
            </div>

            <div role="tablist" aria-label="Pull request" className="mt-4.5 -ml-2.5 flex gap-0.5">
              {(
                [
                  ["talk", "Conversation"],
                  ["files", `Files ${pr.files}`],
                  ["commits", `Commits ${pr.commits.length}`],
                ] as const
              ).map(([value, label]) => (
                <BarButton key={value} role="tab" aria-selected={tab === value} data-testid={`pull-request-tab-${value}`} onClick={() => setTab(value)}>
                  {label}
                </BarButton>
              ))}
            </div>

            {tab === "talk" ? <Talk pr={pr} now={now} /> : tab === "files" ? <Files projectId={projectId} number={number} headSha={pr.headSha} /> : <Commits pr={pr} now={now} />}

            {tab !== "talk" ? null : (
              <div data-testid="pull-request-status" className="mt-6 overflow-hidden rounded-card bg-surface shadow-hairline">
                <ul className="divide-y divide-sidebar-line">
                  {statusRows(pr).map((r) => (
                    <li key={r.key} data-testid="pull-request-status-row" data-tone={r.tone} className="flex min-h-9.5 items-center gap-2.5 px-3.5 py-2 text-ui-base text-text">
                      <ToneMark tone={r.tone} />
                      <span className="min-w-0 flex-1 break-words">{r.text}</span>
                      <span className="shrink-0 text-ui-sm text-s3-muted">{r.end}</span>
                    </li>
                  ))}
                </ul>
                {log === null ? null : (
                  <pre data-testid="pull-request-log" tabIndex={0} aria-label="Log" className="max-h-96 overflow-auto border-t border-sidebar-line bg-bg px-3.5 py-3 font-mono text-ui-xs whitespace-pre-wrap text-s3-muted">
                    {log}
                  </pre>
                )}
                {notice === null ? null : (
                  <p
                    role="status"
                    data-testid="pull-request-notice"
                    data-kind={notice.kind}
                    className={cn("border-t border-sidebar-line px-3.5 py-2.5 text-ui-sm break-words", notice.kind === "error" ? "text-status-danger" : "text-status-success")}
                  >
                    {notice.text}
                  </p>
                )}
                {pr.prState !== "OPEN" ? null : failed.length > 0 ? (
                  <Footer>
                    {runs.length > 0 ? (
                      <Button type="button" variant="quiet" data-testid="pull-request-log-toggle" aria-expanded={log !== null} className={cn(ACTION, "-ml-2 font-normal")} disabled={busy !== null} onClick={showLog}>
                        {busy === "log" ? <Spinner className="size-icon-sm" /> : null}
                        {log === null ? "Show log" : "Hide log"}
                      </Button>
                    ) : failed[0]?.url ? (
                      <Button asChild variant="quiet" className={cn(ACTION, "-ml-2 font-normal")}>
                        <a href={failed[0].url} target="_blank" rel="noreferrer">
                          Show log
                        </a>
                      </Button>
                    ) : null}
                    <span className="flex-1" />
                    {runs.length > 0 ? (
                      <Button type="button" variant="ghost" data-testid="pull-request-rerun" className={cn(ACTION, FILLED)} disabled={busy !== null} onClick={rerun}>
                        {busy === "rerun" ? <Spinner className="size-icon-sm" /> : <Icon name="refresh" size="sm" />}
                        Run again
                      </Button>
                    ) : null}
                    {askClaude === null ? null : (
                      <Button type="button" data-testid="pull-request-fix" className={ACTION} disabled={busy !== null} onClick={fix}>
                        {busy === "fix" ? <Spinner className="size-icon-sm" /> : <Icon name="ai" size="sm" />}
                        Let Claude fix it
                      </Button>
                    )}
                  </Footer>
                ) : (
                  <Footer>
                    {pr.fork ? null : (
                      <label className="flex items-center gap-2.5 text-ui-base text-text">
                        <Checkbox data-testid="pull-request-delete-branch" checked={deleteBranch} onChange={(e) => setDeleteBranch(e.target.checked)} />
                        Delete the branch after merging
                      </label>
                    )}
                    <span className="flex-1" />
                    <MergeButton off={mergeOff(pr)} methods={pr.methods} busy={busy !== null} merging={busy === "merge"} onMerge={merge} />
                  </Footer>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

const ACTION = "h-8 rounded-md px-3.5 text-ui-sm";
const Footer = ({ children }: { readonly children: ReactNode }) => <div className="flex flex-wrap items-center gap-2 border-t border-sidebar-line px-3.5 py-3">{children}</div>;

/** The repository's usual way to merge, and the others behind the arrow. */
function MergeButton({
  off,
  methods,
  busy,
  merging,
  onMerge,
}: {
  readonly off: string | null;
  readonly methods: ReadonlyArray<ScmMergeMethod>;
  readonly busy: boolean;
  readonly merging: boolean;
  readonly onMerge: (m: ScmMergeMethod) => void;
}) {
  const first = methods[0] ?? "squash";
  const others = methods.slice(1);
  return (
    <span className="flex items-center gap-2">
      {off === null ? null : (
        <span data-testid="pull-request-merge-off" className="text-ui-sm text-s3-muted">
          {off}
        </span>
      )}
      <span className="flex gap-px">
        <Button type="button" data-testid="pull-request-merge" className={cn(ACTION, others.length > 0 && "rounded-r-none")} disabled={busy || off !== null} onClick={() => onMerge(first)}>
          {merging ? <Spinner className="size-icon-sm" /> : null}
          {MERGE_LABEL[first]}
        </Button>
        {others.length === 0 ? null : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" data-testid="pull-request-merge-other" aria-label="Merge another way" title="Merge another way" className="h-8 w-7.5 rounded-md rounded-l-none px-0" disabled={busy || off !== null}>
                <Icon name="chevronDown" size="sm" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {others.map((m) => (
                <DropdownMenuItem key={m} data-testid={`pull-request-merge-${m}`} onSelect={() => onMerge(m)}>
                  {MERGE_LABEL[m]}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </span>
    </span>
  );
}

/** A review without words still says what it decided. */
const reviewWord = (state: string | undefined): string =>
  state === "APPROVED" ? "Approved" : state === "CHANGES_REQUESTED" ? "Asked for changes" : state === "DISMISSED" ? "Review dismissed" : "Reviewed";

function Talk({ pr, now }: { readonly pr: ScmPrDetail; readonly now: number }) {
  return (
    <ol data-testid="pull-request-talk" className="mt-5 flex flex-col gap-5">
      {pr.remarks.map((r, i) => {
        const name = personName(r) || "Someone";
        const body = r.body.trim();
        const word = r.kind === "review" ? reviewWord(r.review) : "";
        return (
          <li key={`${r.kind}-${r.at}-${i}`} data-testid="pull-request-remark" data-kind={r.kind} className="flex gap-3">
            <Initial name={name} size="lg" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-2 text-ui-base text-text">
                <b className="font-semibold">{name}</b>
                <span className="text-s3-muted">{whenIso(r.at, now)}</span>
                {/* The decision is said here when the words under it are the reviewer's own. */}
                {word !== "" && body !== "" && r.review !== "COMMENTED" ? <span className="text-ui-sm text-s3-muted">{word}</span> : null}
              </div>
              <div className="mt-0.75 text-ui-row leading-5.25 break-words text-text">
                {body !== "" ? <RichMarkdown text={body} scopeId={`pr-${pr.number}-${i}`} streaming={false} variant="card" /> : <span className={r.kind === "opened" ? "text-s3-muted" : undefined}>{r.kind === "opened" ? "No description." : `${word}.`}</span>}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** Past this many files each one opens on its own click. */
const OPEN_FILES = 10;

function Files({ projectId, number, headSha }: { readonly projectId: string; readonly number: number; readonly headSha: string }) {
  const [got, setGot] = useState<{ readonly files: ReadonlyArray<DiffFile>; readonly truncated: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    let alive = true;
    void call((c) => c.ScmPrFiles({ projectId, number })).then((r) => {
      if (!alive) return;
      if (r.ok) {
        setGot(r.value);
        setError(null);
      } else setError(errorText(r.error));
    });
    return () => {
      alive = false;
    };
  }, [projectId, number, headSha]);
  if (error !== null)
    return (
      <p role="alert" className="mt-5 text-ui-sm text-status-danger">
        Could not read the files: {error}
      </p>
    );
  if (got === null) return <GitNote>Reading the files…</GitNote>;
  if (got.files.length === 0) return <GitNote>No file changed.</GitNote>;
  return (
    <ul data-testid="pull-request-files" className="mt-5 flex flex-col gap-3">
      {got.files.map((f, i) => {
        const open = toggled.has(f.path) !== i < OPEN_FILES;
        return (
          <li key={f.path} data-testid="pull-request-file" data-path={f.path} className="overflow-hidden rounded-card shadow-hairline">
            <Button
              type="button"
              variant="ghost"
              aria-expanded={open}
              onClick={() =>
                setToggled((old) => {
                  const next = new Set(old);
                  if (!next.delete(f.path)) next.add(f.path);
                  return next;
                })
              }
              className="h-10 w-full justify-start gap-2 rounded-none px-3.5 text-left text-ui-base font-normal text-text focus-visible:ring-inset has-[>svg]:px-3.5"
            >
              <Icon name={open ? "chevronDown" : "chevronRight"} size="sm" className="text-s3-muted" />
              <PathText path={f.path} />
              <Counts additions={f.additions} deletions={f.deletions} />
              <span className="flex-1" />
              <ChangeLetter change={changeOfDiffStatus(f.status)} />
            </Button>
            {open ? (
              <div className="overflow-auto border-t border-sidebar-line">
                <FileDiffBody file={f} diffStyle="unified" signs />
              </div>
            ) : null}
          </li>
        );
      })}
      {got.truncated ? <li className="text-ui-sm text-s3-muted">There is more than can be shown here. Open it in the browser to see every file.</li> : null}
    </ul>
  );
}

function Commits({ pr, now }: { readonly pr: ScmPrDetail; readonly now: number }) {
  return (
    <ul data-testid="pull-request-commits" className="mt-5 divide-y divide-sidebar-line overflow-hidden rounded-card shadow-hairline">
      {pr.commits.map((c) => (
        <li key={c.sha} className="flex h-13 items-center gap-3 px-3.5">
          <span className="flex min-w-0 flex-1 flex-col gap-0.75">
            <span className="truncate text-ui-base font-medium text-text">{c.subject}</span>
            <span className="flex items-center gap-1.5 text-ui-sm text-s3-muted">
              {c.author === "" ? null : <Initial name={c.author} size="xs" />}
              <span className="truncate">{[c.author, whenIso(c.at, now)].filter((t) => t !== "").join(", ")}</span>
            </span>
          </span>
          <span className="font-mono text-ui-xs text-s3-muted">{c.sha.slice(0, 7)}</span>
          <HeadButton icon="copy" label="Copy commit id" onClick={() => copyText(c.sha)} />
        </li>
      ))}
    </ul>
  );
}

import { type ScmBranch, type ScmCommitDetail, type ScmLogRow, type ScmTarget } from "@aftermath/contracts";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { call } from "@/data/connection";
import { useNow } from "@/lib/use-now";
import { type DiffStyle, FileDiffBody } from "@/review/file-diff";
import { ChangeLetter } from "./git-file";
import { changeOfDiffStatus } from "./git-status";
import { GitLabel, GitSearch, GitWho } from "./git-ui";
import { matchesCommit } from "./git-view";
import { agoText, errorText } from "./scm-view";
import { HISTORY_ROW_H, LogPager, shownRefChips, splitMessage } from "./scm-part2-view";

/*
 * Git panel part 2 §S7, UI v3 (VSlackGitHistory, GitHub Desktop's layout): the list on the left,
 * 48 px rows with the subject over the author and time, the row's branches and tags as quiet mono
 * labels and an arrow on commits not pushed yet; the open commit on the right, its message and
 * who made it (co-authors from the trailers), then its files beside the chosen file's diff. The
 * newest commit opens by itself. A filter narrows the loaded commits by subject, author or sha;
 * the branch chip beside it reads one branch's history from the server. Pages of 100 commits, a
 * virtual list; the next page loads as the list nears its end. The server still lays out the
 * graph's lanes (`data-lane`); the design draws none.
 */

const PAGE = 100;
/** The branch chip's "every branch" (no branch name has a `*`). */
const ALL = "*";
/** An agent's commit shows the agent's mark, not an initial (VSlackGitHistory). */
const byAgent = (author: string) => /^claude( code)?$/i.test(author.trim());

export function ScmHistory({
  projectId,
  target,
  nonce,
  revertDisabled,
  onRevert,
}: {
  projectId: string;
  target: ScmTarget;
  nonce: number;
  /** P8b: why Revert is off (an agent runs here, an action is busy), or null. */
  revertDisabled?: string | null;
  /** P8b: reverts the commit on the checked-out branch (after the owner confirmed); resolves whether it did. */
  onRevert?: (sha: string) => Promise<boolean>;
}) {
  const [reverting, setReverting] = useState<{ readonly sha: string; readonly subject: string } | null>(null);
  const [revertBusy, setRevertBusy] = useState(false);
  const [rows, setRows] = useState<ReadonlyArray<ScmLogRow>>([]);
  const [remotes, setRemotes] = useState<ReadonlyArray<string> | undefined>(undefined);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<ScmCommitDetail | null>(null);
  const [filter, setFilter] = useState("");
  /** The branch chip: one branch's history, or null for every branch. */
  const [branch, setBranch] = useState<string | null>(null);
  const [branches, setBranches] = useState<ReadonlyArray<ScmBranch>>([]);
  const [file, setFile] = useState<string | null>(null);
  const [diffStyle, setDiffStyle] = useState<DiffStyle>("unified");
  const scroller = useRef<HTMLDivElement>(null);
  /** The owner picked a commit: the newest one no longer opens by itself. */
  const picked = useRef(false);
  /** The newest read asked for: an older answer (the newest commit's, after a click) is dropped. */
  const asked = useRef(0);
  const project = target.kind === "project";
  // What the next request asks for; the pager drops answers to requests made before a reset.
  const source = useRef({ projectId, target, branch });
  source.current = { projectId, target, branch };
  const [pager] = useState(
    () =>
      new LogPager<ScmLogRow>(
        async (skip) => {
          const { projectId: p, target: t, branch: b } = source.current;
          const r = await call((c) => c.ScmLog({ projectId: p, target: t, skip, limit: PAGE, ...(b === null ? {} : { ref: b }) }));
          if (r.ok && r.value.remotes !== undefined) setRemotes(r.value.remotes);
          return r.ok ? { ok: true, commits: r.value.commits, hasMore: r.value.hasMore } : { ok: false, error: errorText(r.error) };
        },
        (u) => {
          if ("error" in u) {
            setError(u.error);
            return;
          }
          setError(null);
          setRows(u.rows);
          setHasMore(u.hasMore);
        },
      ),
  );

  useEffect(() => {
    setOpen(null);
    // The old rows go too: the newest commit opens from the new list, not the old one.
    setRows([]);
    setHasMore(false);
    picked.current = false;
    asked.current += 1;
    void pager.reset();
  }, [pager, projectId, target, nonce, branch]);

  // The branch chip's list: the project's local branches (a card worktree has its own branch only).
  useEffect(() => setBranch(null), [projectId, target]);
  useEffect(() => {
    if (!project) {
      setBranches([]);
      return;
    }
    let alive = true;
    void call((c) => c.ScmBranches({ projectId })).then((r) => {
      if (alive && r.ok) setBranches(r.value);
    });
    return () => {
      alive = false;
    };
  }, [projectId, project, nonce]);

  const shown = useMemo(() => (filter.trim() === "" ? rows : rows.filter((r) => matchesCommit(r, filter))), [rows, filter]);

  const virtualizer = useVirtualizer({
    count: shown.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => HISTORY_ROW_H,
    overscan: 12,
  });
  const items = virtualizer.getVirtualItems();
  const last = items.at(-1)?.index ?? 0;
  useEffect(() => {
    if (hasMore && last >= shown.length - 20) void pager.more();
  }, [hasMore, last, shown.length, pager]);

  const show = async (sha: string, byOwner: boolean) => {
    if (byOwner) picked.current = true;
    const seq = ++asked.current;
    const r = await call((c) => c.ScmCommitDetail({ projectId, target, sha }));
    if (seq !== asked.current) return;
    if (r.ok) {
      setOpen(r.value);
      setFile(r.value.files[0]?.path ?? null);
    } else setError(errorText(r.error));
  };
  // The newest commit opens by itself, until the owner picks one.
  const newest = rows[0]?.sha ?? null;
  const nothingOpen = open === null;
  useEffect(() => {
    if (newest !== null && nothingOpen && !picked.current) void show(newest, false);
    // `show` reads the current project and target; it runs again when the newest commit changes or the list resets.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [newest, nothingOpen]);

  // Ticks, so "2 min ago" stays true while the list sits idle.
  const now = useNow();
  const openFile = open?.files.find((f) => f.path === file) ?? open?.files[0] ?? null;
  const message = splitMessage(open?.message ?? "");
  const additions = open?.files.reduce((n, f) => n + (f.additions ?? 0), 0) ?? 0;
  const deletions = open?.files.reduce((n, f) => n + (f.deletions ?? 0), 0) ?? 0;

  return (
    <div data-testid="scm-history" className="flex min-h-0 flex-1 gap-3 px-4 pt-3.5 pb-4">
      <div className="flex min-h-0 w-82.5 shrink-0 flex-col gap-1.5">
        <div className="flex shrink-0 gap-1.5">
          <GitSearch data-testid="scm-history-filter" value={filter} onChange={setFilter} placeholder="Filter commits" className="flex-1" />
          {project ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  data-testid="scm-history-branch"
                  data-branch={branch ?? undefined}
                  aria-label={branch === null ? "Every branch's commits" : `${branch}'s commits`}
                  className="inline-flex h-8 max-w-36 shrink-0 items-center gap-1.5 rounded-lg bg-s3-fill px-2.5 text-ui-sm text-text outline-none hover:bg-s3-fill-2 focus-visible:ring-3 focus-visible:ring-ring/50"
                >
                  <Icon name="branch" size="sm" className="text-s3-muted" />
                  <span className="min-w-0 truncate">{branch ?? "All"}</span>
                  <Icon name="chevronDown" size="sm" className="text-s3-muted" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="max-h-80 min-w-52 overflow-auto">
                <DropdownMenuRadioGroup value={branch ?? ALL} onValueChange={(v) => setBranch(v === ALL ? null : v)}>
                  <DropdownMenuRadioItem value={ALL} data-testid="scm-history-branch-item" data-value="">
                    All branches
                  </DropdownMenuRadioItem>
                  {branches.length > 0 ? <DropdownMenuSeparator /> : null}
                  {branches.map((b) => (
                    <DropdownMenuRadioItem key={b.name} value={b.name} data-testid="scm-history-branch-item" data-value={b.name}>
                      <span className="min-w-0 truncate font-mono text-ui-sm">{b.name}</span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
        {error !== null ? (
          <p role="alert" className="px-2 py-2 text-ui-sm text-status-danger">
            {error}
          </p>
        ) : null}
        {rows.length === 0 && error === null ? (
          <EmptyState illustration="noChanges" title="No commits yet" description="Commits show here once the branch has one." />
        ) : null}
        <div ref={scroller} className="min-h-0 flex-1 overflow-auto">
          <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
            {items.map((v) => {
              const row = shown[v.index];
              if (row === undefined) return null;
              const chips = shownRefChips(row.refs, remotes);
              return (
                <button
                  key={row.sha}
                  type="button"
                  data-testid="scm-log-row"
                  data-sha={row.sha}
                  data-lane={row.lane}
                  data-unpushed={row.unpushed === true || undefined}
                  aria-current={open?.sha === row.sha || undefined}
                  onClick={() => void show(row.sha, true)}
                  className="absolute left-0 flex w-full items-center gap-2.5 rounded-lg px-2 text-left outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50 aria-[current=true]:bg-s3-fill-2"
                  style={{ top: v.start, height: HISTORY_ROW_H }}
                >
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-ui-base text-text">{row.subject}</span>
                    <span className="flex min-w-0 items-center gap-1.25 text-ui-sm text-s3-muted">
                      <GitWho name={row.author} agent={byAgent(row.author)} />
                      <time dateTime={new Date(row.at).toISOString()} title={new Date(row.at).toLocaleString()} className="shrink-0 tabular-nums">
                        · {agoText(row.at, now)}
                      </time>
                    </span>
                  </span>
                  {chips.slice(0, 1).map((c) => (
                    <GitLabel
                      key={c.name}
                      data-testid="scm-log-ref"
                      data-head={c.head || undefined}
                      data-tag={c.tag || undefined}
                      data-remote={c.remote || undefined}
                      title={chips.map((x) => x.name).join(", ")}
                      className="max-w-28 font-mono"
                    >
                      <span className="truncate">{c.name}</span>
                    </GitLabel>
                  ))}
                  {row.unpushed === true ? <Icon name="arrowUp" size="sm" label="Not pushed yet" data-testid="scm-log-unpushed" className="shrink-0 text-s3-muted" /> : null}
                </button>
              );
            })}
          </div>
        </div>
      </div>
      {open !== null ? (
        <div data-testid="scm-commit-detail" data-sha={open.sha} className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
          <div className="flex shrink-0 flex-col gap-1.5 rounded-card bg-surface px-4 py-3.5 shadow-hairline">
            <span className="flex items-center gap-2">
              <span className="min-w-0 flex-1 text-ui-lg font-bold text-text">{message.subject}</span>
              {onRevert === undefined ? null : (
                <Button
                  type="button"
                  size="compact"
                  variant="outline"
                  data-testid="scm-commit-revert"
                  disabled={revertDisabled != null || open.parents.length > 1 || open.parents.length === 0}
                  title={
                    revertDisabled ??
                    (open.parents.length > 1 ? "A merge commit can't be reverted here" : open.parents.length === 0 ? "The first commit can't be reverted" : "Undo this commit's changes in a new commit")
                  }
                  onClick={() => setReverting({ sha: open.sha, subject: message.subject })}
                >
                  <Icon name="undo" size="sm" />
                  Revert
                </Button>
              )}
            </span>
            {message.body === "" ? null : <p className="max-h-32 overflow-auto text-ui-sm break-words whitespace-pre-wrap text-s3-muted">{message.body}</p>}
            <span data-testid="scm-commit-meta" className="flex min-w-0 flex-wrap items-center gap-1.5 text-ui-sm text-s3-muted">
              <GitWho name={open.author} agent={byAgent(open.author)} />
              {message.coAuthors.map((name) => (
                <span key={name} className="flex min-w-0 items-center gap-1.5">
                  <span>and</span>
                  <GitWho name={name} agent={byAgent(name)} />
                </span>
              ))}
              <span aria-hidden="true">·</span>
              <span className="font-mono" title={`${open.sha} · ${new Date(open.at).toLocaleString()}`}>
                {open.sha.slice(0, 7)}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {open.files.length} {open.files.length === 1 ? "file" : "files"}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                +{additions} −{deletions}
              </span>
            </span>
          </div>
          <div className="flex min-h-0 flex-1 gap-3">
            <ul className="flex min-h-0 w-45 shrink-0 flex-col gap-px overflow-auto">
              {open.files.map((f) => (
                <li key={f.path} data-testid="scm-commit-file" data-path={f.path}>
                  <button
                    type="button"
                    aria-current={openFile?.path === f.path || undefined}
                    title={f.oldPath === undefined ? f.path : `${f.oldPath} → ${f.path}`}
                    onClick={() => setFile(f.path)}
                    className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-ui-sm text-text outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50 aria-[current=true]:bg-s3-fill-2"
                  >
                    <span className="min-w-0 flex-1 truncate">{f.path.split("/").at(-1)}</span>
                    <ChangeLetter change={changeOfDiffStatus(f.status)} />
                  </button>
                </li>
              ))}
              {open.truncated ? <li className="px-2 py-2 text-ui-sm text-status-warning">More files changed than can be listed.</li> : null}
            </ul>
            {openFile !== null ? (
              <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl bg-surface shadow-hairline">
                <div className="flex h-10 shrink-0 items-center gap-2.5 border-b border-sidebar-line pr-2.5 pl-3.5">
                  <span className="min-w-0 flex-1 truncate font-mono text-ui-sm text-text" title={openFile.path}>
                    {openFile.path}
                  </span>
                  {openFile.additions !== null ? (
                    <span className="shrink-0 font-mono text-ui-sm text-s3-muted tabular-nums">
                      +{openFile.additions} −{openFile.deletions ?? 0}
                    </span>
                  ) : null}
                  <SegmentedControl size="sm" aria-label="Diff layout" value={diffStyle} onValueChange={(v) => setDiffStyle(v as DiffStyle)}>
                    <SegmentedControlItem value="unified">Unified</SegmentedControlItem>
                    <SegmentedControlItem value="split">Split</SegmentedControlItem>
                  </SegmentedControl>
                </div>
                <div className="min-h-0 flex-1 overflow-auto">
                  <FileDiffBody file={openFile} diffStyle={diffStyle} />
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
      <ConfirmDialog
        open={reverting !== null}
        title="Revert commit"
        description={
          reverting === null
            ? ""
            : `Make a new commit on this branch that undoes “${reverting.subject}” (${reverting.sha.slice(0, 7)})? Nothing is pushed, and you can undo it.`
        }
        confirmLabel="Revert"
        busy={revertBusy}
        testId="scm-revert-confirm"
        onConfirm={() => {
          if (reverting === null || onRevert === undefined) return;
          setRevertBusy(true);
          void onRevert(reverting.sha).finally(() => {
            setRevertBusy(false);
            setReverting(null);
          });
        }}
        onCancel={() => setReverting(null)}
      />
    </div>
  );
}

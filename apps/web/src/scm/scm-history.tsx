import type { ScmCommitDetail, ScmLogRow, ScmTarget } from "@aftermath/contracts";
import { useVirtualizer } from "@tanstack/react-virtual";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { call } from "@/data/connection";
import { useNow } from "@/lib/use-now";
import { type DiffStyle, FileDiffBody } from "@/review/file-diff";
import { Counts, FileHead, HeadButton, openProjectFile, PathText } from "./git-diff-head";
import { ChangeLetter } from "./git-file";
import { copyText } from "./git-row-menu";
import { changeOfDiffStatus } from "./git-status";
import { ASIDE, GitNote, GitSearch, Initial, SPLIT } from "./git-ui";
import { matchesCommit } from "./git-view";
import { HISTORY_ROW_H, LogPager, shownRefChips, splitMessage } from "./scm-part2-view";
import { errorText, whenText } from "./scm-view";

/*
 * History, in the Code tab: the branch's commits in the left column (52 px rows: the subject over
 * who and when, an arrow on commits not pushed yet), the open commit beside them: its subject, who
 * made it (co-authors from the trailers), its files and the chosen file's diff. The newest commit
 * opens by itself. The search narrows the loaded commits by subject, author or sha. Pages of 100
 * commits, a virtual list; the next page loads as the list nears its end. Another branch's commits
 * show when the Branches tab asks for them (`other`), with a line to go back.
 */

const PAGE = 100;
/** An agent's commit shows the agent's mark, not an initial. */
const byAgent = (author: string) => /^claude( code)?$/i.test(author.trim());

/** Who made it, before their name: an agent's mark, else their initial. */
const Face = ({ name, size }: { readonly name: string; readonly size: "xs" | "sm" }) =>
  byAgent(name) ? <Icon name="claude" size="sm" label="An agent" className="text-brand-claude" /> : name === "" ? null : <Initial name={name} size={size} />;

export function ScmHistory({
  projectId,
  target,
  branch,
  other,
  onOwnBranch,
  nonce,
  tabs,
  revertDisabled,
  onRevert,
}: {
  projectId: string;
  target: ScmTarget;
  /** The branch whose commits show; null (no branch checked out): every branch's. */
  branch: string | null;
  /** `branch` is not the checked-out one. */
  other: boolean;
  onOwnBranch: () => void;
  nonce: number;
  /** The left column's Changes / History tabs. */
  tabs: ReactNode;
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
  /** The list's first page came in (an empty one says so). */
  const [loaded, setLoaded] = useState(false);
  /** The commit whose id was copied last. */
  const [copied, setCopied] = useState<string | null>(null);
  const [file, setFile] = useState<string | null>(null);
  const [diffStyle, setDiffStyle] = useState<DiffStyle>("unified");
  const scroller = useRef<HTMLDivElement>(null);
  /** The owner picked a commit: the newest one no longer opens by itself. */
  const picked = useRef(false);
  /** The newest read asked for: an older answer (the newest commit's, after a click) is dropped. */
  const asked = useRef(0);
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
          setLoaded(true);
          setHasMore(u.hasMore);
        },
      ),
  );

  useEffect(() => {
    setOpen(null);
    // The old rows go too: the newest commit opens from the new list, not the old one.
    setRows([]);
    setHasMore(false);
    setLoaded(false);
    picked.current = false;
    asked.current += 1;
    void pager.reset();
  }, [pager, projectId, target, nonce, branch]);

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
    <div data-testid="scm-history" data-branch={branch ?? undefined} className={SPLIT}>
      <aside className={ASIDE}>
        {tabs}
        <div className="shrink-0 border-b border-sidebar-line px-2.5 py-2">
          <GitSearch data-testid="scm-history-filter" value={filter} onChange={setFilter} placeholder="Search commits" className="bg-transparent" />
        </div>
        {other ? (
          <div data-testid="scm-history-other" className="flex h-9 shrink-0 items-center gap-2 border-b border-sidebar-line pr-1.5 pl-3.5 text-ui-sm text-s3-muted">
            <span className="min-w-0 flex-1 truncate">
              Commits of <span className="font-mono text-text">{branch}</span>
            </span>
            <Button type="button" variant="quiet" size="icon-xs" aria-label="Back to the current branch" onClick={onOwnBranch}>
              <Icon name="close" size="sm" />
            </Button>
          </div>
        ) : null}
        {error !== null ? (
          <p role="alert" className="px-3.5 py-2 text-ui-sm text-status-danger">
            {error}
          </p>
        ) : null}
        {rows.length === 0 && error === null && loaded ? <EmptyState illustration="noChanges" title="No commits yet" description="Commits show here once the branch has one." /> : null}
        {rows.length > 0 && shown.length === 0 ? <GitNote>No commit matches the search.</GitNote> : null}
        <div ref={scroller} className="min-h-0 flex-1 overflow-auto max-@2xl:h-64 max-@2xl:flex-none">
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
                  title={chips.length === 0 ? undefined : chips.map((c) => c.name).join(", ")}
                  onClick={() => void show(row.sha, true)}
                  className="absolute left-0 flex w-full items-center gap-2.5 border-b border-sidebar-line px-3.5 text-left outline-none hover:bg-s3-fill focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset aria-[current=true]:bg-s3-fill"
                  style={{ top: v.start, height: HISTORY_ROW_H }}
                >
                  <span className="flex min-w-0 flex-1 flex-col gap-0.75">
                    <span className="truncate text-ui-base font-medium text-text">{row.subject}</span>
                    <span className="flex min-w-0 items-center gap-1.5 text-ui-sm text-s3-muted">
                      <Face name={row.author} size="xs" />
                      <span className="min-w-0 truncate">
                        {row.author === "" ? "" : `${row.author}, `}
                        <time dateTime={new Date(row.at).toISOString()} title={new Date(row.at).toLocaleString()}>
                          {whenText(row.at, now)}
                        </time>
                      </span>
                    </span>
                  </span>
                  {/* The branches and tags on a commit: in its tooltip, and said here. */}
                  {chips.map((c) => (
                    <span key={c.name} data-testid="scm-log-ref" data-head={c.head || undefined} data-tag={c.tag || undefined} data-remote={c.remote || undefined} className="sr-only">
                      {c.name}
                    </span>
                  ))}
                  {row.unpushed === true ? (
                    <span title="Not pushed yet" className="flex shrink-0">
                      <Icon name="push" size="sm" label="Not pushed yet" data-testid="scm-log-unpushed" className="text-s3-muted" />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      </aside>
      {open !== null ? (
        <main data-testid="scm-commit-detail" data-sha={open.sha} className="flex min-h-96 min-w-0 flex-1 flex-col @2xl:min-h-0">
          <div className="flex shrink-0 items-center gap-3 border-b border-sidebar-line py-3.5 pr-3 pl-4">
            <div className="flex min-w-0 flex-1 flex-col gap-1.25">
              <h2 className="text-ui-lg font-semibold break-words text-text">{message.subject}</h2>
              {message.body === "" ? null : <p className="max-h-32 overflow-auto text-ui-sm break-words whitespace-pre-wrap text-s3-muted">{message.body}</p>}
              <span data-testid="scm-commit-meta" className="flex min-w-0 flex-wrap items-center gap-x-1.75 gap-y-1 text-ui-sm text-s3-muted">
                <Face name={open.author} size="sm" />
                <span className="truncate">{open.author}</span>
                {message.coAuthors.map((name) => (
                  <span key={name} className="flex min-w-0 items-center gap-1.75">
                    <span>and</span>
                    <Face name={name} size="sm" />
                    <span className="truncate">{name}</span>
                  </span>
                ))}
                <span className="font-mono text-ui-xs" title={`${open.sha} · ${new Date(open.at).toLocaleString()}`}>
                  {open.sha.slice(0, 7)}
                </span>
                <span>
                  {open.files.length} {open.files.length === 1 ? "file" : "files"}
                </span>
                <Counts additions={additions} deletions={deletions} />
              </span>
            </div>
            <HeadButton
              icon={copied === open.sha ? "check" : "copy"}
              label={copied === open.sha ? "Copied" : "Copy commit id"}
              data-testid="scm-commit-copy"
              className="size-7.5"
              onClick={() => {
                copyText(open.sha);
                setCopied(open.sha);
              }}
            />
            {onRevert === undefined ? null : (
              <HeadButton
                icon="undo"
                label={
                  revertDisabled ??
                  (open.parents.length > 1 ? "A merge commit can't be reverted here" : open.parents.length === 0 ? "The first commit can't be reverted" : "Revert this commit")
                }
                data-testid="scm-commit-revert"
                className="size-7.5"
                disabled={other || revertDisabled != null || open.parents.length !== 1}
                onClick={() => setReverting({ sha: open.sha, subject: message.subject })}
              />
            )}
          </div>
          <div className="flex min-h-0 flex-1">
            <ul aria-label="Files in this commit" className="flex min-h-0 w-52.5 shrink-0 flex-col overflow-auto border-r border-sidebar-line max-@2xl:w-40">
              {open.files.map((f) => (
                <li key={f.path} data-testid="scm-commit-file" data-path={f.path}>
                  <button
                    type="button"
                    aria-current={openFile?.path === f.path || undefined}
                    title={f.oldPath === undefined ? f.path : `${f.oldPath} → ${f.path}`}
                    onClick={() => setFile(f.path)}
                    className="flex h-8 w-full items-center gap-2.5 px-3.5 text-left text-ui-base text-text outline-none hover:bg-s3-fill focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset aria-[current=true]:bg-s3-fill"
                  >
                    <PathText path={f.path} className="flex-1" />
                    <ChangeLetter change={changeOfDiffStatus(f.status)} />
                  </button>
                </li>
              ))}
              {open.truncated ? <li className="px-3.5 py-2 text-ui-sm text-status-warning">More files changed than can be listed.</li> : null}
            </ul>
            {openFile !== null ? (
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                <FileHead path={openFile.path} note={<Counts additions={openFile.additions} deletions={openFile.deletions} />}>
                  <HeadButton icon="splitRight" label="Side by side" aria-pressed={diffStyle === "split"} onClick={() => setDiffStyle((d) => (d === "split" ? "unified" : "split"))} />
                  {target.kind === "project" ? <HeadButton icon="fileCode" label="Open file" disabled={openFile.status === "deleted"} onClick={() => void openProjectFile(projectId, openFile.path)} /> : null}
                </FileHead>
                <div className="min-h-0 flex-1 overflow-auto">
                  <FileDiffBody file={openFile} diffStyle={diffStyle} signs />
                </div>
              </div>
            ) : (
              <GitNote>No file changed in this commit.</GitNote>
            )}
          </div>
        </main>
      ) : (
        <main className="hidden flex-1 @2xl:block" />
      )}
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

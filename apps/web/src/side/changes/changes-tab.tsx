import {
  type DiffBaseChoice,
  type DiffFile,
  type EditorTargetInfo,
  editorTargetKey,
  SCM_POLL_MS,
  type ScmStatus,
  type ScmTarget,
} from "@aftermath/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { CommentCount, CommentedDiff, CommentsOf } from "@/comments/line-notes";
import { call } from "@/data/connection";
import { type DiffError, useDiff } from "@/data/diff";
import { refreshProjectGit } from "@/data/project-git";
import { useThreadMeta } from "@/data/store";
import type { ActiveChat } from "@/dock/dock-store";
import { openScm } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import type { DiffStyle } from "@/review/file-diff";
import { Counts, HeadButton } from "@/scm/git-diff-head";
import { ChangeLetter } from "@/scm/git-file";
import { GitRowMenu } from "@/scm/git-row-menu";
import { CHANGE_LOOK, changeOfDiffStatus, dirGroupsOf, dirLabel } from "@/scm/git-status";
import { PickBox } from "@/scm/scm-change-list";
import { landDraft } from "@/scm/scm-part2-view";
import { requestScmReveal } from "@/scm/scm-reveal";
import { errorText, fileRowsOf, type ScmFileRow, splitPath } from "@/scm/scm-view";
import { openInEditorLater } from "../editor/open-later";
import type { SideTab } from "../side-tabs-store";
import { baseText, canDiscard, discardConfirmText, emptyText, firstChangedLine, inStatus } from "./changes-view";
import { ReviewPane } from "@/review/review-pane";
import { CommitLine, type CommitWay } from "./commit-line";
import { memoryOf, onChangesOf } from "./open-changes";

/*
 * The side panel's Changes tab: the current thread's checkout (the project root, or its card's or
 * its own worktree) against a base the owner picks: Uncommitted (HEAD) or This branch (everything
 * since the worktree's branch point). In the project's checkout it commits too: each file has a box
 * that puts it in the commit, over them the message and the button. The files read as one flat list
 * or by folder (remembered); the selected file's diff is below, unified or side by side
 * (remembered). Live: the shared diff refresh (a turn's end, focus) plus a re-read every few
 * seconds while the thread's agent is running (not while it waits on an approval) and the window
 * shows. Writes follow the Git page's rules; a worktree is view-only here (and says so while its
 * card's agent runs).
 */

const DIFF_STYLE_KEY = "aftermath.changes.diffStyle";
const TREE_KEY = "aftermath.changes.tree";
/** While the chat's agent runs, its checkout's diff is re-read this often (coalesced with the rest; a hidden window skips it). */
export const CHANGES_LIVE_MS = 3_000;
/** What stays over a change scrolled to: two lines or so. */
const CHANGE_MARGIN_PX = 40;

const readDiffStyle = (): DiffStyle => {
  try {
    const v = window.localStorage.getItem(DIFF_STYLE_KEY);
    return v === "split" ? "split" : "unified";
  } catch {
    return "unified";
  }
};
const writeDiffStyle = (style: DiffStyle): void => {
  try {
    window.localStorage.setItem(DIFF_STYLE_KEY, style);
  } catch {
    // Storage blocked: the choice lasts while the app runs.
  }
};

const readTree = (): boolean => {
  try {
    return window.localStorage.getItem(TREE_KEY) === "true";
  } catch {
    return false;
  }
};

const FAILURE_COPY: Record<DiffError, string> = {
  timeout: "Git took too long to compute the diff.",
  "git-error": "Git could not compute the diff.",
  "output-too-large": "The diff is too large to compute.",
  "git-missing": "Git was not found. Install git to see changes.",
  "unsupported-repo": "This partial clone needs a newer git to diff without fetching, so it was not diffed.",
  disconnected: "Not connected to the server.",
  unavailable: "The diff is unavailable for this thread.",
};

/** The checkout the chat works in, as the Editor and Source Control see it. */
interface Checkout {
  readonly info: EditorTargetInfo | null;
  /** The Source Control target for it; null for a chat worktree that is not a card's. */
  readonly scm: ScmTarget | null;
}

const scmTargetOf = (info: EditorTargetInfo): ScmTarget | null =>
  info.target.kind === "project" ? { kind: "project" } : info.cardId !== null ? { kind: "card", cardId: info.cardId } : null;

/** Reads which checkout the chat works in (once per chat). */
function useCheckout(projectId: string, threadId: string): Checkout | null {
  const [checkout, setCheckout] = useState<Checkout | null>(null);
  useEffect(() => {
    let alive = true;
    setCheckout(null);
    void call((c) => c.EditorTargets({ projectId, threadId })).then((r) => {
      if (!alive) return;
      if (!r.ok) {
        setCheckout({ info: null, scm: null });
        return;
      }
      const key = editorTargetKey(r.value.current);
      const info = r.value.targets.find((t) => editorTargetKey(t.target) === key) ?? null;
      setCheckout({ info, scm: info === null ? null : scmTargetOf(info) });
    });
    return () => {
      alive = false;
    };
  }, [projectId, threadId]);
  return checkout;
}

/** The checkout's git status (Source Control's rules: what may be staged, and whether writes are blocked). */
function useScmStatus(projectId: string, target: ScmTarget | null, nonce: number): ScmStatus | null {
  const [status, setStatus] = useState<ScmStatus | null>(null);
  const key = target === null ? null : JSON.stringify(target);
  useEffect(() => {
    if (key === null) {
      setStatus(null);
      return;
    }
    const t = JSON.parse(key) as ScmTarget;
    let alive = true;
    const read = () =>
      void call((c) => c.ScmGetStatus({ projectId, target: t })).then((r) => {
        if (alive && r.ok) setStatus(r.value);
      });
    read();
    const id = window.setInterval(read, SCM_POLL_MS);
    window.addEventListener("focus", read);
    return () => {
      alive = false;
      window.clearInterval(id);
      window.removeEventListener("focus", read);
    };
  }, [projectId, key, nonce]);
  return status;
}

/** A file's row: its box (in the project's checkout), its name with the folder quiet after it, its actions and its change's letter. */
function FileRow({
  file,
  row,
  nested,
  selected,
  readOnly,
  canPick,
  onSelect,
  onPick,
  onOpen,
  onDiscard,
}: {
  file: DiffFile;
  /** The file as git's status lists it; undefined until read, or when only the branch changed it. */
  row: ScmFileRow | undefined;
  nested: boolean;
  selected: boolean;
  readOnly: boolean;
  canPick: boolean;
  onSelect: () => void;
  onPick: (row: ScmFileRow) => void;
  onOpen: () => void;
  /** Null where nothing may be discarded. */
  onDiscard: (() => void) | null;
}) {
  const change = row?.change === "untracked" ? "added" : changeOfDiffStatus(file.status);
  const { dir, name } = splitPath(file.path);
  const from = file.oldPath !== undefined && file.oldPath !== file.path ? file.oldPath : null;
  const action = "relative z-10 size-6 text-s3-muted opacity-0 group-hover/row:opacity-100 group-data-[selected]/row:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100";
  return (
    <li
      data-testid="changes-row"
      data-path={file.path}
      data-status={CHANGE_LOOK[change].letter}
      data-staged={row?.staged}
      data-selected={selected || undefined}
      className={cn("group/row relative flex h-7.5 shrink-0 items-center gap-2.5 px-3.5 text-ui-base hover:bg-s3-fill", nested && "pl-8", selected && "bg-s3-fill")}
    >
      {canPick ? (
        <PickBox
          data-testid="changes-row-stage"
          state={row?.staged ?? "none"}
          label={row?.staged === "all" ? `Leave ${file.path} out of the commit` : `Put ${file.path} in the commit`}
          disabled={readOnly || row === undefined || row.change === "conflicted"}
          onToggle={() => row !== undefined && onPick(row)}
        />
      ) : null}
      <button
        type="button"
        data-testid="changes-row-open"
        aria-current={selected || undefined}
        title={from === null ? file.path : `${from} → ${file.path}`}
        onClick={onSelect}
        className="flex min-h-6 min-w-0 flex-1 items-center gap-2 text-left outline-offset-2 after:absolute after:inset-0"
      >
        <span className={cn("max-w-full shrink-0 truncate", change === "deleted" ? "text-s3-muted line-through" : "text-text")}>{name}</span>
        {nested || dir === "" ? null : <span className="min-w-0 truncate text-ui-sm text-s3-muted">{dirLabel(dir)}</span>}
      </button>
      <CommentCount path={file.path} />
      <span className="flex shrink-0 items-center">
        {file.status === "deleted" ? null : <HeadButton icon="fileCode" label="Open file" size="icon-xs" data-testid="changes-open-editor" className={action} onClick={onOpen} />}
        {onDiscard === null ? null : <HeadButton icon="undo" label="Discard changes" size="icon-xs" data-testid="changes-discard" disabled={readOnly} className={action} onClick={onDiscard} />}
        <ChangeLetter change={change} className="w-5 text-right" />
      </span>
    </li>
  );
}

/** Scrolls a diff to the changed lines after (or before) the ones at the top of the view. */
const scrollToChange = (scroller: HTMLElement, way: 1 | -1): void => {
  const root = scroller.querySelector("diffs-container")?.shadowRoot;
  if (root == null) return;
  const top = scroller.getBoundingClientRect().top;
  const starts: number[] = [];
  let end = Number.NEGATIVE_INFINITY;
  const lines = [...root.querySelectorAll<HTMLElement>("[data-line][data-line-type^='change-']")].map((el) => el.getBoundingClientRect()).sort((a, b) => a.top - b.top);
  for (const line of lines) {
    // A gap between two changed lines starts another change.
    if (line.top - end > 1) starts.push(line.top - top - CHANGE_MARGIN_PX);
    end = Math.max(end, line.bottom);
  }
  const next = way === 1 ? starts.find((y) => y > 1) : starts.findLast((y) => y < -1);
  if (next !== undefined) scroller.scrollBy({ top: next });
};

function ChangesBody({
  chat,
  tab,
  threadId,
  projectId,
  worktree,
  running,
}: {
  chat: ActiveChat;
  tab: SideTab;
  threadId: string;
  projectId: string;
  worktree: boolean;
  running: boolean;
}) {
  const mem = memoryOf(tab.id);
  const [base, setBaseState] = useState<DiffBaseChoice>(() => (worktree ? (mem.base ?? "default") : "head"));
  const [selectedPath, setSelectedState] = useState<string | null>(mem.selected);
  const [diffStyle, setDiffStyle] = useState<DiffStyle>(readDiffStyle);
  const [tree, setTree] = useState(readTree);
  const [message, setMessageState] = useState(mem.message);
  const [committing, setCommitting] = useState<CommitWay | null>(null);
  const [drafting, setDrafting] = useState(false);
  const [pendingDraft, setPendingDraft] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [statusNonce, setStatusNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ readonly kind: "ok" | "error"; readonly text: string } | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState<ReadonlyArray<string> | null>(null);
  const setBase = (b: DiffBaseChoice) => {
    mem.base = b;
    setBaseState(b);
  };
  const messageRef = useRef(message);
  const setMessage = (m: string) => {
    mem.message = m;
    messageRef.current = m;
    setMessageState(m);
  };
  const setSelected = useCallback(
    (p: string | null) => {
      mem.selected = p;
      setSelectedState(p);
    },
    [mem],
  );

  useEffect(() => onChangesOf((thread, path) => thread === threadId && setSelected(path)), [threadId, setSelected]);

  const checkout = useCheckout(projectId, threadId);
  const scmStatus = useScmStatus(projectId, checkout?.scm ?? null, statusNonce);
  const { result, loading, error, refresh, want } = useDiff(threadId, projectId, true, worktree, base);

  // Live while the agent works: the shared, coalesced refresh of this checkout.
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, CHANGES_LIVE_MS);
    return () => window.clearInterval(id);
  }, [running, refresh]);

  const ok = result?.state === "ok" ? result : null;
  const files = useMemo(() => ok?.files ?? [], [ok]);
  // By folder: root files first, so "the first one" is the first shown.
  const dirs = useMemo(() => dirGroupsOf(files, (f) => splitPath(f.path).dir), [files]);
  const shown = useMemo(() => (tree ? dirs.flatMap((d) => d.items) : files), [tree, dirs, files]);
  // The selected file, else the first one; a file gone from the list gives way to the first.
  const selected = files.find((f) => f.path === selectedPath) ?? shown[0] ?? null;
  const selectedKey = selected?.path ?? null;
  useEffect(() => {
    if (selectedKey === null) return;
    want(selectedKey, true);
    return () => want(selectedKey, false);
  }, [selectedKey, want]);

  const pickStyle = (style: DiffStyle) => {
    setDiffStyle(style);
    writeDiffStyle(style);
  };

  const pickTree = () => {
    setTree(!tree);
    try {
      window.localStorage.setItem(TREE_KEY, String(!tree));
    } catch {
      // Storage blocked: the choice lasts while the tab does.
    }
  };

  const scmOk = scmStatus?.state === "ok" ? scmStatus : null;
  const writeBlock =
    scmOk !== null ? scmOk.writeBlock : checkout?.info?.running === true ? "An agent is running on this card — stop it to edit" : null;
  // Picking, committing and discarding: the project checkout only, while the Git page would allow them.
  const ownCheckout = checkout?.scm?.kind === "project" && scmOk !== null;
  const readOnly = !ownCheckout || scmOk.writeBlock !== null || busy || committing !== null;
  const rows = useMemo(() => new Map(fileRowsOf(scmOk?.entries ?? []).map((row) => [row.entry.path, row])), [scmOk]);
  const pickable = [...rows.values()].filter((row) => row.change !== "conflicted");
  const picked = pickable.filter((row) => row.staged !== "none");
  const all = pickable.length > 0 && pickable.every((row) => row.staged === "all") ? "all" : picked.length > 0 ? "some" : "none";
  const discardable = pickable.filter((row) => canDiscard(row.entry)).map((row) => row.entry.path);
  /** A rename is both its paths. */
  const pathsOf = (list: ReadonlyArray<ScmFileRow>) => list.flatMap((row) => (row.entry.origPath === undefined ? [row.entry.path] : [row.entry.path, row.entry.origPath]));

  const reread = () => {
    setStatusNonce((n) => n + 1);
    refresh();
    void refreshProjectGit(projectId);
  };
  const act = async (what: "ScmStage" | "ScmUnstage" | "ScmDiscard", paths: ReadonlyArray<string>) => {
    const target = checkout?.scm;
    if (target == null || paths.length === 0) return;
    setBusy(true);
    setNotice(null);
    const r = await call((c) => c[what]({ projectId, target, paths: [...paths] }));
    setBusy(false);
    if (!r.ok) setNotice({ kind: "error", text: errorText(r.error) });
    reread();
  };
  /** Back to the last commit. Git discards what is not picked, so a picked file is left out first. */
  const discard = async (paths: ReadonlyArray<string>) => {
    const target = checkout?.scm;
    if (target == null) return;
    const list = paths.flatMap((p) => rows.get(p) ?? []);
    const staged = pathsOf(list.filter((row) => row.staged !== "none"));
    if (staged.length > 0) {
      setBusy(true);
      const r = await call((c) => c.ScmUnstage({ projectId, target, paths: staged }));
      if (!r.ok) {
        setBusy(false);
        setNotice({ kind: "error", text: errorText(r.error) });
        return;
      }
    }
    await act("ScmDiscard", pathsOf(list));
  };
  const commit = async (way: CommitWay) => {
    const target = checkout?.scm;
    if (target == null) return;
    setCommitting(way);
    setNotice(null);
    const done = await call((c) => c.ScmCommit({ projectId, target, message, ...(way === "amend" ? { amend: true } : {}) }));
    if (!done.ok) setNotice({ kind: "error", text: errorText(done.error) });
    else {
      setMessage("");
      const sha = done.value.sha.slice(0, 7);
      if (way === "push") {
        const pushed = await call((c) => c.ScmPush({ projectId, target }));
        setNotice(pushed.ok ? { kind: "ok", text: `Committed ${sha}. ${pushed.value.message}` } : { kind: "error", text: `Committed ${sha}, but not pushed. ${errorText(pushed.error)}` });
      } else setNotice({ kind: "ok", text: way === "amend" ? `The last commit is now ${sha}` : `Committed ${sha}` });
    }
    setCommitting(null);
    reread();
  };
  const draft = async () => {
    const target = checkout?.scm;
    if (target == null) return;
    setDrafting(true);
    setNotice(null);
    const r = await call((c) => c.ScmDraftMessage({ projectId, target }));
    setDrafting(false);
    if (!r.ok) return setNotice({ kind: "error", text: errorText(r.error) });
    const landed = landDraft(messageRef.current, r.value.message);
    if ("fill" in landed) setMessage(landed.fill);
    else setPendingDraft(landed.confirm);
  };

  const openEditor = (f: DiffFile) =>
    openInEditorLater({ threadId, path: f.path, line: firstChangedLine(f.patch) });
  const openSourceControl = (f: DiffFile | null) => {
    const target = checkout?.scm;
    if (target === undefined || target === null) return;
    if (f !== null) requestScmReveal(projectId, { target, path: f.path });
    openScm(projectId);
  };

  const state = result === null ? (error !== null ? "failed" : "loading") : result.state;
  const baseWords = ok === null ? null : baseText(ok.base);
  const fileRow = (f: DiffFile, nested: boolean) => (
    <FileRow
      key={f.path}
      file={f}
      row={rows.get(f.path)}
      nested={nested}
      selected={f.path === selected?.path}
      readOnly={readOnly}
      canPick={ownCheckout}
      onSelect={() => setSelected(f.path)}
      onPick={(row) => void act(row.staged === "all" ? "ScmUnstage" : "ScmStage", pathsOf([row]))}
      onOpen={() => openEditor(f)}
      onDiscard={ownCheckout && discardable.includes(f.path) ? () => setConfirmDiscard([f.path]) : null}
    />
  );

  return (
    <div
      data-testid="changes-tab"
      data-state={state}
      data-base={base}
      data-loading={loading ? "true" : "false"}
      data-chat={chat.key}
      className="-ml-4 flex h-full min-h-0 flex-col @container"
    >
      <div role="toolbar" aria-label="Changes" className="flex h-10 shrink-0 items-center gap-0.5 pr-2.5 pl-3.5">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="row" data-testid="changes-base" title={baseWords === null ? undefined : `Compared with ${baseWords.replace(/^vs /, "")}`} className="relative z-10 -ml-2 gap-1.5 text-ui-base font-normal">
              {base === "head" ? "Uncommitted" : "This branch"}
              <Icon name="chevronDown" size="sm" className="text-s3-muted" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-56">
            <DropdownMenuRadioGroup value={base} onValueChange={(v) => setBase(v === "default" ? "default" : "head")}>
              <DropdownMenuRadioItem value="head" data-testid="changes-base-head">
                Uncommitted
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="default" data-testid="changes-base-branch" disabled={!worktree} title={worktree ? undefined : "Only a worktree has a branch point"}>
                This branch
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        {ok === null ? null : (
          <span data-testid="changes-base-text" data-kind={ok.base.kind} className="sr-only">
            {`${ok.totals.files} ${ok.totals.files === 1 ? "file" : "files"} ${baseWords}`}
          </span>
        )}
        <span className="flex-1" />
        <HeadButton icon="folder" label={tree ? "View as list" : "View as tree"} data-testid="changes-tree" aria-pressed={tree} onClick={pickTree} />
        <HeadButton icon="reload" label="Refresh" data-testid="changes-refresh" onClick={refresh} className={loading ? "[&_svg]:animate-spin motion-reduce:[&_svg]:animate-none" : undefined} />
        <GitRowMenu label="More" data-testid="changes-more">
          <DropdownMenuItem data-testid="changes-open-git" disabled={checkout?.scm == null} onSelect={() => openSourceControl(null)}>
            <Icon name="sourceControl" size="sm" />
            Open the Git page
          </DropdownMenuItem>
          {ownCheckout ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" data-testid="changes-discard-all" disabled={readOnly || discardable.length === 0} onSelect={() => setConfirmDiscard(discardable)}>
                <Icon name="undo" size="sm" />
                Discard every change
              </DropdownMenuItem>
            </>
          ) : null}
        </GitRowMenu>
      </div>
      {ownCheckout && rows.size > 0 ? (
        <CommitLine
          message={message}
          picked={picked.length}
          blocked={scmOk.writeBlock !== null}
          busy={committing}
          drafting={drafting}
          canPush={scmOk.header.branch !== null}
          canAmend={scmOk.header.oid !== null}
          onMessage={setMessage}
          onDraft={() => void draft()}
          onCommit={(way) => void commit(way)}
        />
      ) : null}
      {/* Why nothing can be written: a card's running agent, or a merge or rebase in progress. */}
      {writeBlock !== null && checkout?.scm != null ? (
        <div data-testid="changes-readonly" role="status" className="flex min-h-8 shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 text-ui-sm text-text-muted">
          <Icon name="lock" size="sm" className="text-hue-amber" />
          {writeBlock}
        </div>
      ) : null}
      {notice !== null ? (
        <div data-testid="changes-notice" role={notice.kind === "error" ? "alert" : "status"} className={cn("flex min-h-8 shrink-0 items-center gap-2 px-3.5 pb-2 text-ui-sm", notice.kind === "error" ? "text-status-danger" : "text-s3-muted")}>
          <Icon name={notice.kind === "error" ? "failed" : "check"} size="sm" className="shrink-0" />
          {notice.text}
        </div>
      ) : null}
      {error !== null && result !== null ? (
        <div data-testid="changes-stale" className="flex min-h-8 shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 text-ui-sm text-danger-text">
          <Icon name="warning" size="sm" />
          {`Out of date: ${FAILURE_COPY[error]}`}
        </div>
      ) : null}
      {state === "loading" ? (
        <div data-testid="changes-loading" className="flex items-center gap-2 p-3 text-ui-sm text-text-muted">
          <Spinner className="size-icon-sm" />
          Computing changes…
        </div>
      ) : state === "failed" && error !== null ? (
        <EmptyState className="h-full" illustration="error" title="Could not compute the diff" description={FAILURE_COPY[error]} />
      ) : state === "no-git" ? (
        <EmptyState className="h-full" illustration="noResults" title="Not a git repository" description="There is no history to compare this folder with." />
      ) : state === "missing" ? (
        <EmptyState className="h-full" illustration="error" title="Folder missing" description="This thread's checkout could not be found." />
      ) : files.length === 0 ? (
        <EmptyState data-testid="changes-empty" className="h-full" illustration="noChanges" title="No changes" description={emptyText(base, worktree)} />
      ) : (
        <>
          <div className="flex h-8 shrink-0 items-center gap-2.5 px-3.5 text-ui-sm text-s3-muted">
            {ownCheckout ? (
              <PickBox
                data-testid="changes-stage-all"
                state={all}
                label={all === "all" ? "Leave every file out of the commit" : "Put every file in the commit"}
                disabled={readOnly || pickable.length === 0}
                onToggle={() => void (all === "all" ? act("ScmUnstage", pathsOf(pickable)) : act("ScmStage", pathsOf(pickable.filter((row) => row.staged !== "all"))))}
              />
            ) : null}
            {`${files.length} changed ${files.length === 1 ? "file" : "files"}`}
          </div>
          <ul data-testid="changes-files" aria-label="Changed files" className="flex max-h-2/5 shrink-0 flex-col overflow-y-auto pb-2.5">
            {tree
              ? dirs.flatMap((d) =>
                  d.dir === ""
                    ? d.items.map((f) => fileRow(f, false))
                    : [
                        <li key={`dir:${d.dir}`} data-testid="git-dir" data-dir={dirLabel(d.dir)} className="flex h-7.5 shrink-0 items-center gap-2 px-3.5 text-ui-base text-s3-muted">
                          <Icon name="folderOpen" size="sm" className="shrink-0" />
                          <span className="min-w-0 truncate">{dirLabel(d.dir)}</span>
                        </li>,
                        ...d.items.map((f) => fileRow(f, true)),
                      ],
                )
              : files.map((f) => fileRow(f, false))}
          </ul>
          {selected !== null ? (
            <section data-testid="changes-file" data-path={selected.path} aria-label={`Diff of ${selected.path}`} className="flex min-h-0 flex-1 flex-col">
              <div className="flex h-9.5 shrink-0 items-center gap-2 border-y border-sidebar-line pr-2.5 pl-3.5 text-ui-base text-text">
                <span className="min-w-0 truncate font-medium" title={selected.path}>
                  {splitPath(selected.path).name}
                </span>
                <span data-testid="changes-file-counts">
                  <Counts additions={selected.additions} deletions={selected.deletions} />
                </span>
                <CommentCount path={selected.path} />
                <span className="flex-1" />
                <HeadButton icon="chevronUp" label="Previous change" data-testid="changes-previous" onClick={() => scroller.current !== null && scrollToChange(scroller.current, -1)} />
                <HeadButton icon="chevronDown" label="Next change" data-testid="changes-next" onClick={() => scroller.current !== null && scrollToChange(scroller.current, 1)} />
                <HeadButton
                  icon="splitRight"
                  label="Side by side"
                  data-testid="changes-style"
                  data-style={diffStyle}
                  aria-pressed={diffStyle === "split"}
                  onClick={() => pickStyle(diffStyle === "split" ? "unified" : "split")}
                />
                {/* The Git page lists uncommitted changes only: a file only on the branch has no row
                    there. Until the status is read (or while it fails) the button stays; the page
                    says so if the file has no row. */}
                {checkout?.scm != null && (scmOk === null || inStatus(scmOk.entries, selected.path)) ? (
                  <HeadButton icon="maximize" label="Open full diff" data-testid="changes-open-scm" onClick={() => openSourceControl(selected)} />
                ) : null}
              </div>
              {/* The diff's code box takes focus inside its shadow root; the host (what the page sees
                  as focused) draws the ring, so keyboard focus is always visible. */}
              <div ref={scroller} className="min-h-0 flex-1 overflow-auto py-2 [&_diffs-container:focus-within:not(:has(:focus))]:outline-2 [&_diffs-container:focus-within:not(:has(:focus))]:-outline-offset-2 [&_diffs-container:focus-within:not(:has(:focus))]:outline-text">
                <CommentedDiff file={selected} diffStyle={diffStyle} signs />
              </div>
            </section>
          ) : null}
        </>
      )}
      <ConfirmDialog
        open={confirmDiscard !== null}
        title="Discard changes?"
        description={discardConfirmText(confirmDiscard?.length ?? 1)}
        confirmLabel="Discard"
        danger
        testId="changes-discard-confirm"
        onCancel={() => setConfirmDiscard(null)}
        onConfirm={() => {
          const p = confirmDiscard;
          setConfirmDiscard(null);
          if (p !== null) void discard(p);
        }}
      />
      <ConfirmDialog
        open={pendingDraft !== null}
        title="Replace your message?"
        description={pendingDraft ?? ""}
        confirmLabel="Replace"
        testId="changes-draft-confirm"
        onConfirm={() => {
          if (pendingDraft !== null) setMessage(pendingDraft);
          setPendingDraft(null);
        }}
        onCancel={() => setPendingDraft(null)}
      />
    </div>
  );
}

export function ChangesTab({ chat, tab }: { chat: ActiveChat; tab: SideTab }) {
  const meta = useThreadMeta(chat.threadId);
  if (chat.threadId === null || meta === undefined) {
    return <EmptyState className="h-full" illustration="noChanges" title="No changes yet" description="This thread's changes show here after its first message." />;
  }
  const worktree = meta.worktree !== undefined;
  // Several repositories: each with its own files, one after another.
  if ((meta.repos?.length ?? 0) > 1)
    return (
      <div data-testid="changes-tab" data-repos={meta.repos?.length} className="-ml-4 h-full min-h-0">
        <ReviewPane threadId={meta.id} projectId={meta.projectId} visible />
      </div>
    );
  return (
    <CommentsOf threadId={meta.id}>
      <ChangesBody
        // Another chat (or the chat's checkout changing kind) starts over: its own base and selection.
        key={`${meta.id}:${worktree ? "w" : "r"}`}
        chat={chat}
        tab={tab}
        threadId={meta.id}
        projectId={meta.projectId}
        worktree={worktree}
        // Only a running turn edits files; one waiting on an approval (maybe for hours) does not.
        running={meta.status === "running"}
      />
    </CommentsOf>
  );
}

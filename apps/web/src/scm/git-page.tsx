import {
  type LineSelection,
  SCM_POLL_MS,
  type ScmBranch,
  type ScmCardTarget,
  type ScmConflictState,
  type ScmFileDiffResult,
  type ScmFlowResult,
  type ScmResolution,
  type ScmStatus,
  type ScmTarget,
  type ScmUndoEntry,
  type ScmWorktree,
} from "@aftermath/contracts";
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { fetchedText } from "@/board/git-line";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { SegmentedControl, SegmentedControlItem, Tabs, TabsList, TabsTrigger } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { useBoard } from "@/data/board";
import { call } from "@/data/connection";
import { refreshProjectGit } from "@/data/project-git";
import { useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import type { DiffStyle } from "@/review/file-diff";
import { CommitBox } from "./commit-box";
import { BANNER_BUTTON, GitBanner } from "./git-banner";
import { GitBranches } from "./git-branches";
import { Counts, FileHead, HeadButton, openProjectFile } from "./git-diff-head";
import { GitEmptyArt } from "./git-empty";
import { BranchButton, type GitTab, HeaderTabs, ProjectButton, SyncButton } from "./git-header";
import { GitIssues } from "./git-issues";
import { GitPullRequests } from "./git-pull-requests";
import { ASIDE, FILLED, SPLIT } from "./git-ui";
import { messageParts } from "./git-view";
import { MergeScreen } from "./merge-screen";
import { ScmBranchMenu } from "./scm-branch-menu";
import { ScmChangeList } from "./scm-change-list";
import { ScmDiffView, type SelectionAction } from "./scm-diff-view";
import { ScmHistory } from "./scm-history";
import { scmKeyAction } from "./scm-keys";
import { conflictCardText, conflictPrompt, landDraft, mergeWords } from "./scm-part2-view";
import { onScmReveal, type ScmReveal, takeScmReveal } from "./scm-reveal";
import { ScmSyncLine, UndoSyncDialog } from "./scm-sync-line";
import {
  behindText,
  cleanText,
  discardConfirmText,
  errorText,
  fileRowsOf,
  groupsOf,
  offlineHost,
  offlineText,
  remoteOf,
  type ScmFileRow,
  stagedCount,
  switchConfirmText,
  syncAction,
} from "./scm-view";
import { diffOfSelected, type ScmSelected } from "./selected-diff";
import { useAskClaude } from "./use-claude";

/*
 * The Git page, one project's git. The header picks the project (or one of its cards' worktrees)
 * and the branch, and its third button is the branch's next step: pull, push, publish or fetch.
 * Code holds the changes with the commit box, and the history; Branches (with the worktrees), Pull
 * requests and Issues are its other tabs. What stands in the way shows under the header: commits on
 * the remote the owner does not have, a remote that cannot be reached. While a merge is stopped on
 * conflicts, Code is the merge screen. The status is read again on open, on window focus, every
 * `SCM_POLL_MS` while shown and after every action, and every refusal shows in the server's own
 * words. Nothing here pushes, or changes anything on a remote, but the owner's own click.
 */

const PROJECT: ScmTarget = { kind: "project" };

type Selected = ScmSelected;
type LinesRequest = { readonly action: SelectionAction; readonly selection: LineSelection; readonly what: string };

type Notice = { readonly kind: "ok" | "error"; readonly text: string };

export type { GitTab } from "./git-header";

const targetValue = (t: ScmTarget): string => (t.kind === "project" ? "project" : `card:${t.cardId}`);

export function GitPage({
  projectId,
  visible,
  initialTab = "changes",
  onPickProject,
}: {
  readonly projectId: string;
  readonly visible: boolean;
  readonly initialTab?: GitTab;
  /** The repository picker chose another project. */
  readonly onPickProject: (projectId: string) => void;
}) {
  const workspace = useWorkspace();
  const projects = useMemo(() => (workspace?.projects ?? []).map(({ project }) => ({ id: project.id, name: project.name })), [workspace]);
  const projectName = projects.find((p) => p.id === projectId)?.name ?? "Repository";
  const [target, setTarget] = useState<ScmTarget>(PROJECT);
  const [status, setStatus] = useState<ScmStatus | null>(null);
  const [targets, setTargets] = useState<ReadonlyArray<ScmCardTarget>>([]);
  const [undo, setUndo] = useState<ReadonlyArray<ScmUndoEntry>>([]);
  const [selected, setSelected] = useState<Selected | null>(null);
  // The last diff read, with the row it was read for (`diffOfSelected`).
  const [loadedDiff, setLoadedDiff] = useState<{ readonly for: Selected; readonly result: ScmFileDiffResult } | null>(null);
  const diff = diffOfSelected(loadedDiff, selected);
  const [tab, setTab] = useState<GitTab>(initialTab);
  const [diffStyle, setDiffStyle] = useState<DiffStyle>("unified");
  /** The Code tab's left column. */
  const [left, setLeft] = useState<"changes" | "history">("changes");
  /** History of another branch than the shown one ("Show its commits" on the Branches tab). */
  const [historyOf, setHistoryOf] = useState<string | null>(null);
  /** The file whose hunks show their own actions ("Pick parts of"). */
  const [partsOf, setPartsOf] = useState<string | null>(null);
  /** The last push that did not go through, in git's words; null once one does. */
  const [pushFailed, setPushFailed] = useState<string | null>(null);
  const [details, setDetails] = useState(false);
  /** The host an action could not reach ("" when git names none); null while it answers. */
  const [unreachable, setUnreachable] = useState<string | null>(null);
  const [undoingSync, setUndoingSync] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [discardLines, setDiscardLines] = useState<LinesRequest | null>(null);
  const [drafting, setDrafting] = useState(false);
  const [pendingDraft, setPendingDraft] = useState<string | null>(null);
  const [historyNonce, setHistoryNonce] = useState(0);
  const [conflicts, setConflicts] = useState<ScmConflictState | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [discarding, setDiscarding] = useState<ReadonlyArray<string> | null>(null);
  const [branchesOpen, setBranchesOpen] = useState(false);
  const [branches, setBranches] = useState<ReadonlyArray<ScmBranch> | null>(null);
  const [worktrees, setWorktrees] = useState<ReadonlyArray<ScmWorktree> | null>(null);
  const [worktreeError, setWorktreeError] = useState<string | null>(null);
  const [prCount, setPrCount] = useState<number | null>(null);
  const [issueCount, setIssueCount] = useState<number | null>(null);
  const [switching, setSwitching] = useState<{ branch: string; create: boolean } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const targetRef = useRef(target);
  targetRef.current = target;
  /** The target the shown status was read for (a reveal selects only in its own target's rows). */
  const statusFor = useRef<string | null>(null);
  /** Status reads started so far, and the one the shown status came from (a reveal waits for a later one). */
  const readSeq = useRef(0);
  const statusSeq = useRef(0);
  /**
   * "Open in Source Control" from the side panel's Changes tab: the file to select once listed, by
   * a status read started after the request (`after`: the reads started before it).
   */
  const [reveal, setReveal] = useState<(ScmReveal & { readonly after: number }) | null>(null);
  /** The box as it is now (a drafted message lands seconds later; text typed meanwhile must not be lost). */
  const messageRef = useRef(message);
  messageRef.current = message;

  /** A refresh asked for while one runs (a target switch, an action): one more pass after it. */
  const again = useRef(false);
  /** The refresh running now (with any pass asked for meanwhile): every caller waits for it all. */
  const running = useRef<Promise<void> | null>(null);
  const refreshOnce = useCallback(async (): Promise<void> => {
    const t = targetRef.current;
    const seq = ++readSeq.current;
    const [s, list, u] = await Promise.all([
      call((c) => c.ScmGetStatus({ projectId, target: t })),
      call((c) => c.ScmTargets({ projectId })),
      call((c) => c.ScmUndoList({ projectId, target: t })),
    ]);
    if (targetRef.current !== t) {
      again.current = true;
      return;
    }
    if (s.ok) {
      statusFor.current = targetValue(t);
      statusSeq.current = seq;
      setStatus(s.value);
    } else {
      setNotice({ kind: "error", text: errorText(s.error) });
      // A reveal waiting on this read is dropped: a later poll must not take the owner's selection.
      // A read already in flight before the reveal is not the one it waits for: the queued pass is.
      setReveal((r) => (r !== null && seq > r.after ? null : r));
    }
    if (list.ok) setTargets(list.value);
    if (u.ok) setUndo(u.value);
    setNow(Date.now());
  }, [projectId]);
  const refresh = useCallback((): Promise<void> => {
    if (running.current !== null) {
      // A pass already runs, maybe reading the state from before the caller's change: one more after it.
      again.current = true;
      return running.current;
    }
    const loop = async () => {
      try {
        do {
          again.current = false;
          await refreshOnce();
        } while (again.current);
      } finally {
        running.current = null;
      }
    };
    running.current = loop();
    return running.current;
  }, [refreshOnce]);

  useEffect(() => {
    setStatus(null);
    setSelected(null);
    setLoadedDiff(null);
    setConflicts(null);
    setPushFailed(null);
    setUnreachable(null);
    setHistoryOf(null);
    setPartsOf(null);
    void refresh();
  }, [refresh, target]);

  useEffect(() => {
    if (!visible) return;
    void refresh();
    const id = setInterval(() => void refresh(), SCM_POLL_MS);
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(id);
      window.removeEventListener("focus", onFocus);
    };
  }, [visible, refresh]);

  // The tabs' counts: branches and worktrees from git, open pull requests and issues through gh.
  const loadBranches = useCallback(async () => {
    const r = await call((c) => c.ScmBranches({ projectId }));
    if (r.ok) setBranches(r.value);
  }, [projectId]);
  const loadWorktrees = useCallback(
    async (dirty: boolean) => {
      const r = await call((c) => c.ScmWorktreeList({ projectId, dirty }));
      if (r.ok) {
        setWorktrees(r.value);
        setWorktreeError(null);
      } else setWorktreeError(errorText(r.error));
    },
    [projectId],
  );
  // Read once the page is first shown (a hidden restored panel costs no gh call).
  const counted = useRef(false);
  useEffect(() => {
    if (!visible || counted.current) return;
    counted.current = true;
    let alive = true;
    void loadBranches();
    void loadWorktrees(false);
    void call((c) => c.ScmPrList({ state: "open", projectId, author: "anyone" })).then((r) => {
      if (alive && r.ok && r.value.unavailable.length === 0) setPrCount(r.value.items.length);
    });
    void call((c) => c.ScmIssueList({ state: "open", projectId })).then((r) => {
      if (alive && r.ok && r.value.unavailable.length === 0) setIssueCount(r.value.items.length);
    });
    return () => {
      alive = false;
    };
  }, [visible, projectId, loadBranches, loadWorktrees]);
  useEffect(() => {
    if (!visible) return;
    if (tab !== "branches") return;
    void loadBranches();
    void loadWorktrees(true);
  }, [tab, visible, loadBranches, loadWorktrees]);

  const ok = status?.state === "ok" ? status : null;
  const groups = useMemo(() => (ok === null ? [] : groupsOf(ok.entries)), [ok]);
  const fileRows = useMemo(() => (ok === null ? [] : fileRowsOf(ok.entries)), [ok]);

  // A reveal asked before this page mounted, and every one asked while it is.
  useEffect(() => {
    const take = () => {
      const r = takeScmReveal(projectId);
      if (r === null) return;
      setTab("changes");
      setLeft("changes");
      setTarget((cur) => (targetValue(cur) === targetValue(r.target) ? cur : r.target));
      // Selected only from a status read started after the request (not one in flight already):
      // the file may have changed just now.
      setReveal({ ...r, after: readSeq.current });
      void refresh();
    };
    take();
    return onScmReveal((id) => {
      if (id === projectId) take();
    });
  }, [projectId, refresh]);
  // A reveal into a checkout that cannot be read (no git, gone) is dropped, not kept for later.
  useEffect(() => {
    if (reveal !== null && status !== null && status.state !== "ok") setReveal(null);
  }, [reveal, status]);
  useEffect(() => {
    if (reveal === null || ok === null || statusSeq.current <= reveal.after) return;
    if (statusFor.current !== targetValue(reveal.target) || targetValue(target) !== targetValue(reveal.target)) return;
    const rows = groups.flatMap((g) => g.rows).filter((r) => r.entry.path === reveal.path);
    const row = rows.find((r) => r.side === "unstaged") ?? rows[0];
    if (row !== undefined) setSelected({ path: row.entry.path, side: row.side });
    // Source Control lists uncommitted changes only (a file committed on the branch has no row).
    else setNotice({ kind: "ok", text: `${reveal.path} has no uncommitted changes here.` });
    setReveal(null);
  }, [reveal, ok, groups, target]);
  const staged = ok === null ? 0 : stagedCount(ok.entries);
  const readOnly = ok === null || ok.writeBlock !== null || busy !== null;

  // What is being merged, read again with every status (a file can be fixed outside the app).
  const merging = ok !== null && (ok.operation !== undefined || ok.entries.some((e) => e.kind === "unmerged"));
  useEffect(() => {
    if (!merging) {
      setConflicts(null);
      return;
    }
    let alive = true;
    void call((c) => c.ScmConflicts({ projectId, target })).then((r) => {
      if (alive && r.ok) setConflicts(r.value);
    });
    return () => {
      alive = false;
    };
  }, [projectId, target, merging, status]);
  /** The merge screen takes the Code tab while a file has, or had, conflicts. */
  const mergeOpen = merging && conflicts !== null && conflicts.files.length + (conflicts.done?.length ?? 0) > 0;

  // The selected file's diff, re-read whenever the status changes (it may have changed on disk).
  const selectedStillListed =
    selected !== null && groups.some((g) => g.rows.some((r) => r.entry.path === selected.path && r.side === selected.side));
  useEffect(() => {
    if (selected === null || !selectedStillListed) {
      setLoadedDiff(null);
      return;
    }
    let alive = true;
    const asked = selected;
    void call((c) => c.ScmFileDiff({ projectId, target, path: asked.path, side: asked.side })).then((r) => {
      if (!alive) return;
      if (r.ok) setLoadedDiff({ for: asked, result: r.value });
      else setLoadedDiff(null);
    });
    return () => {
      alive = false;
    };
  }, [projectId, target, selected, selectedStillListed, status]);

  // UI v3: the diff beside the list is never empty while there are changes: the first file shows
  // until the owner picks one (a conflict waits for its Resolve; a reveal picks its own).
  useEffect(() => {
    if (reveal !== null) return;
    if (selected !== null && selectedStillListed) return;
    // Staged or unstaged: the file is followed to its other side.
    const moved = selected === null ? undefined : groups.flatMap((g) => g.rows).find((r) => r.entry.path === selected.path && r.group !== "conflicts");
    if (moved !== undefined) {
      setSelected({ path: moved.entry.path, side: moved.side });
      return;
    }
    const first = fileRows.find((r) => r.change !== "conflicted");
    setSelected(first === undefined ? null : { path: first.entry.path, side: first.side });
  }, [groups, fileRows, selected, selectedStillListed, reveal]);

  /** Runs one write, then refreshes; a refusal shows as the server said it. */
  const act = useCallback(
    async <A,>(
      label: string,
      run: () => Promise<{ ok: true; value: A } | { ok: false; error: unknown }>,
      done?: (a: A) => string | null,
      /** Takes a refusal the page shows its own way: true, and no notice shows. */
      failed?: (error: unknown) => Promise<boolean> | boolean,
    ) => {
      setBusy(label);
      setNotice(null);
      try {
        const r = await run();
        if (r.ok) {
          const text = done?.(r.value) ?? null;
          if (text !== null) setNotice({ kind: "ok", text });
        } else if ((await failed?.(r.error)) !== true) setNotice({ kind: "error", text: errorText(r.error) });
        return r.ok;
      } finally {
        // Busy until the page shows the state after the action (the Undo list included).
        await refresh();
        setBusy(null);
        // The sidebar's git line follows at once.
        void refreshProjectGit(projectId);
      }
    },
    [refresh, projectId],
  );

  const stage = (paths: ReadonlyArray<string>) => act("stage", () => call((c) => c.ScmStage({ projectId, target, paths: [...paths] })));
  const unstage = (paths: ReadonlyArray<string>) =>
    act("unstage", () => call((c) => c.ScmUnstage({ projectId, target, paths: [...paths] })));
  const discard = (paths: ReadonlyArray<string>) =>
    act("discard", () => call((c) => c.ScmDiscard({ projectId, target, paths: [...paths] })), () => null).then(() =>
      setDiscarding(null),
    );
  const commit = () =>
    act(
      "commit",
      () => call((c) => c.ScmCommit({ projectId, target, message })),
      (r) => `Committed ${r.sha.slice(0, 7)}`,
    ).then((done) => {
      if (done) {
        setMessage("");
        setHistoryNonce((n) => n + 1);
      }
    });
  const undoEntry = (id: number) => act("undo", () => call((c) => c.ScmUndo({ projectId, target, id })), () => "Undone");
  // On a branch tracking a remote, Fetch is the app's own sync fetch (clears a paused background
  // fetch, fast-forwards a clean checkout).
  const boardGit = useBoard(projectId, visible && target.kind === "project").git;
  const syncFetch =
    boardGit !== null && boardGit.status.state === "branch" && boardGit.status.remote !== null && boardGit.status.remote !== ".";
  /** A remote that cannot be reached has its own banner instead of a notice. */
  const away = (error: unknown): boolean => {
    const host = offlineHost(errorText(error));
    if (host !== null) setUnreachable(host);
    return host !== null;
  };
  // `FetchProjectNow` answers ok whether or not git's fetch worked (its outcome reaches the next
  // board snapshot as `fetchError`): no "Fetched" notice here, the header says how it went.
  const fetchNow = () =>
    (syncFetch
      ? act("fetch", () => call((c) => c.FetchProjectNow({ projectId })), () => null)
      : act("fetch", () => call((c) => c.ScmFetch({ projectId, target })), (r) => r.message, away)
    ).then((done) => {
      if (done) setUnreachable(null);
    });
  const synced = () => {
    setHistoryNonce((n) => n + 1);
    setUnreachable(null);
  };
  /** Conflicts open the merge screen, which says what is left; anything else is a line. */
  const flowDone = (r: ScmFlowResult): string | null => {
    if (r.outcome === "done") return r.message;
    setTab("changes");
    setLeft("changes");
    return null;
  };
  /** Pulls; with commits on both sides the owner's go on top of the remote's (never pushed here). */
  const pull = () =>
    (ok !== null && ok.header.ahead > 0 && ok.header.behind > 0
      ? act("pull", () => call((c) => c.ScmPullRebase({ projectId, target, push: false })), flowDone, away)
      : act("pull", () => call((c) => c.ScmPull({ projectId, target })), (r) => r.message, away)
    ).then((done) => {
      if (done) synced();
    });
  const push = () =>
    act(
      "push",
      () => call((c) => c.ScmPush({ projectId, target })),
      (r) => r.message,
      async (error) => {
        if (away(error)) return true;
        setPushFailed(errorText(error));
        setDetails(false);
        const rejected = typeof error === "object" && error !== null && "reason" in error && error.reason === "rejected";
        // The remote has commits this Mac has not seen: fetched, so the banner can count them.
        if (rejected) await call((c) => c.ScmFetch({ projectId, target }));
        return rejected;
      },
    ).then((done) => {
      if (!done) return;
      setPushFailed(null);
      synced();
    });
  /** "Pull and push": pull, the owner's commits on top, push. Stops at conflicts, never forces. */
  const pullAndPush = () =>
    act("pull-push", () => call((c) => c.ScmPullRebase({ projectId, target, push: true })), flowDone, away).then((done) => {
      if (!done) return;
      setPushFailed(null);
      synced();
    });
  const finishMerge = () => act("finish", () => call((c) => c.ScmFinishMerge({ projectId, target })), flowDone).then(() => setHistoryNonce((n) => n + 1));
  const cancelMerge = () =>
    act("cancel", () => call((c) => c.ScmCancelMerge({ projectId, target })), (r) => r.message).then(() => {
      setCancelling(false);
      setHistoryNonce((n) => n + 1);
    });
  /** The host that does not answer: an action's, else the background fetch's. */
  const fetchError = boardGit?.status.state === "branch" ? boardGit.status.fetchError : null;
  const offline = target.kind !== "project" ? null : (unreachable ?? (fetchError === null ? null : offlineHost(fetchError)));
  // Back online: fetched once (never pushed), which clears the banner.
  const retry = useRef<() => void>(() => undefined);
  retry.current = () => {
    if (busy === null) void fetchNow();
  };
  useEffect(() => {
    if (!visible || offline === null) return;
    const again = () => retry.current();
    window.addEventListener("online", again);
    return () => window.removeEventListener("online", again);
  }, [visible, offline]);

  /** A new pull request pushed its branch. */
  const pushedForPr = () => {
    setPushFailed(null);
    synced();
    void refresh();
    void refreshProjectGit(projectId);
  };

  /** P8b History: a commit reverted on the shown checkout's branch (confirmed in the history). */
  const revert = (sha: string) =>
    act("revert", () => call((c) => c.ScmRevert({ projectId, target, sha })), (r) => `Reverted ${sha.slice(0, 7)} as ${r.sha.slice(0, 7)}`).then((done) => {
      if (done) setHistoryNonce((n) => n + 1);
      return done;
    });
  /** P8b Worktrees: "Prune idle" (confirmed in the tab) and "New worktree"; the list is read again after. */
  const pruneWorktrees = (paths: ReadonlyArray<string>) =>
    act(
      "prune",
      () => call((c) => c.ScmWorktreePrune({ projectId, paths: [...paths] })),
      (r) =>
        r.kept.length === 0
          ? `Removed ${r.removed.length} ${r.removed.length === 1 ? "worktree" : "worktrees"}`
          : `Removed ${r.removed.length}; kept ${r.kept.map((k) => `${k.path.split("/").at(-1) ?? k.path} (${k.reason})`).join(", ")}`,
    ).then((done) => {
      void loadWorktrees(true);
      return done;
    });
  const addWorktree = (branch: string) =>
    act("worktree", () => call((c) => c.ScmWorktreeAdd({ projectId, branch })), (r) => `Made a worktree of ${branch} at ${r.path}`).then((done) => {
      void loadWorktrees(true);
      return done;
    });

  /** Part 2 §S4: lines or a hunk of the shown diff; carries the hash of the patch it rendered. */
  const applyLines = (req: LinesRequest) => {
    if (selected === null || diff === null) return Promise.resolve(false);
    const { path, side } = selected;
    const patchHash = diff.patchHash;
    return act(req.action, () =>
      call((c) => c.ScmApplySelection({ projectId, target, path, side, patchHash, action: req.action, selection: req.selection })),
    );
  };
  const onLinesAction = (action: SelectionAction, selection: LineSelection, what: string) => {
    if (action === "discard") setDiscardLines({ action, selection, what });
    else void applyLines({ action, selection, what });
  };

  /** Part 2 §S6: ✨ fills the box; it never commits. A message already typed is replaced only on confirm. */
  const draft = async () => {
    setDrafting(true);
    setNotice(null);
    const r = await call((c) => c.ScmDraftMessage({ projectId, target }));
    setDrafting(false);
    if (!r.ok) {
      setNotice({ kind: "error", text: errorText(r.error) });
      return;
    }
    const landed = landDraft(messageRef.current, r.value.message);
    if ("fill" in landed) setMessage(landed.fill);
    else setPendingDraft(landed.confirm);
  };

  const resolve = (path: string, resolution: ScmResolution) => act("resolve", () => call((c) => c.ScmResolve({ projectId, target, path, resolution })));
  const askClaude = useAskClaude(projectId);
  const project = target.kind === "project";
  /** The rest goes to a thread in this checkout; a card's worktree is its agent's, so there it is a card. */
  const askAgent = () => {
    if (conflicts === null) return;
    if (project && askClaude !== null) {
      setBusy("ask-agent");
      void askClaude(conflictPrompt(conflicts)).finally(() => setBusy(null));
      return;
    }
    const where =
      target.kind === "project"
        ? ({ kind: "project" } as const)
        : ({ kind: "card", title: targets.find((t) => t.cardId === target.cardId)?.title ?? null } as const);
    const { title, description } = conflictCardText(conflicts, where);
    void act("ask-agent", () => call((c) => c.CreateCard({ projectId, column: "todo", title, description })), () => "Card created in Todo");
  };

  const openBranches = (open: boolean) => {
    setBranchesOpen(open);
    if (open) void loadBranches();
  };
  const doSwitch = (branch: string, create: boolean) =>
    act(create ? "create" : "switch", () => call((c) => c.ScmSwitchBranch({ projectId, branch, create })), () =>
      create ? `Created ${branch}` : `Switched to ${branch}`,
    ).then((done) => {
      setSwitching(null);
      if (done) {
        setBranchesOpen(false);
        setHistoryNonce((n) => n + 1);
      }
      void loadBranches();
    });
  const requestSwitch = (branch: string, create: boolean) => {
    if (ok !== null && ok.queuedMerges > 0 && ok.header.branch !== null && ok.header.branch !== branch) {
      setSwitching({ branch, create });
      return;
    }
    void doSwitch(branch, create);
  };

  const onMessageKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !readOnly && staged > 0 && messageParts(message).summary.trim() !== "") {
      e.preventDefault();
      void commit();
    }
  };

  const newestOpen = undo.find((u) => !u.undone) ?? null;
  /** ⌥⌘F / ⌥⌘↓ / ⌥⌘↑ while focus is inside the page (the buttons' tooltips name them). */
  const onPanelKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const action = scmKeyAction(e);
    if (action === null || ok === null || !project) return;
    e.preventDefault();
    if (action === "fetch" && busy === null) void fetchNow();
    if (action === "pull" && !readOnly) void pull();
    if (action === "push" && !readOnly && ok.header.branch !== null && ok.header.oid !== null) void push();
  };

  const selectRow = (row: ScmFileRow) => {
    // The owner's own pick wins over a reveal still waiting for its status read.
    setReveal(null);
    setSelected({ path: row.entry.path, side: row.side });
  };
  const pickTarget = (t: ScmTarget) => {
    setTarget((cur) => (targetValue(cur) === targetValue(t) ? cur : t));
    setTab("changes");
    setLeft("changes");
  };
  const selectedRow = selected === null ? undefined : fileRows.find((r) => r.entry.path === selected.path);
  const clean = ok !== null && groups.length === 0;
  const sync =
    ok === null
      ? null
      : syncAction(ok.header, {
          operation: ok.operation,
          pushFailed: pushFailed !== null,
          offline: offline !== null,
          fetched: boardGit === null ? null : fetchedText(boardGit, now),
        });
  const runSync = () => {
    if (sync?.kind === "pull") void pull();
    else if (sync?.kind === "fetch") void fetchNow();
    else void push();
  };
  /** Commits on both sides (known from the last fetch), or a push the remote turned away. */
  const behind =
    ok !== null && project && ok.operation === undefined && offline === null && ok.header.upstream !== null && !ok.header.upstreamGone && ok.header.ahead > 0 && ok.header.behind > 0;
  const parts = selected !== null && (partsOf === selected.path || selectedRow?.staged === "some");

  const writeBlock =
    ok === null || ok.writeBlock === null ? null : (
      <div data-testid="scm-write-block" role="status" className="flex shrink-0 items-start gap-2 border-b border-sidebar-line bg-status-warning-bg px-3.5 py-2 text-ui-sm text-status-warning">
        <Icon name="lock" size="sm" className="mt-0.5" />
        <span>{ok.writeBlock}</span>
      </div>
    );
  /** The Changes list's "…" after its own items: what the header's one button leaves out. */
  const menu: ReactNode = (
    <>
      {selected !== null && selectedRow !== undefined && selectedRow.change !== "conflicted" ? (
        <DropdownMenuItem data-testid="scm-parts" disabled={selectedRow.staged === "some"} onSelect={() => setPartsOf(parts ? null : selected.path)}>
          <Icon name="diff" size="sm" />
          <span className="max-w-72 truncate">{parts ? "Pick the file whole" : `Pick parts of ${selected.path.split("/").at(-1) ?? selected.path}`}</span>
        </DropdownMenuItem>
      ) : null}
      {project && ok !== null ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem data-testid="scm-menu-fetch" disabled={busy !== null} onSelect={() => void fetchNow()}>
            <Icon name="refresh" size="sm" />
            Fetch {remoteOf(ok.header)}
          </DropdownMenuItem>
        </>
      ) : null}
      {newestOpen === null ? null : (
        <DropdownMenuItem data-testid="scm-undo" disabled={readOnly} onSelect={() => void undoEntry(newestOpen.id)}>
          <Icon name="undo" size="sm" />
          <span className="max-w-72 truncate">Undo: {newestOpen.label}</span>
        </DropdownMenuItem>
      )}
      {project && boardGit?.canUndo === true ? (
        <DropdownMenuItem data-testid="scm-sync-undo" disabled={busy !== null} onSelect={() => setUndoingSync(true)}>
          <Icon name="undo" size="sm" />
          Undo last sync
        </DropdownMenuItem>
      ) : null}
    </>
  );
  /** The Code tab's left column: Changes or History, over the list. */
  const leftTabs = (
    <Tabs value={left} onValueChange={(v) => setLeft(v as typeof left)} className="shrink-0 gap-0">
      <TabsList aria-label="Code" className="flex h-10 w-full gap-0 rounded-none border-b border-sidebar-line bg-transparent p-0">
        {(["changes", "history"] as const).map((v) => (
          <TabsTrigger
            key={v}
            value={v}
            aria-controls={undefined}
            data-testid={`scm-left-${v}`}
            className="relative h-full flex-1 gap-1.75 rounded-none text-ui-base font-medium focus-visible:ring-inset data-[state=active]:bg-transparent data-[state=active]:after:absolute data-[state=active]:after:inset-x-0 data-[state=active]:after:bottom-0 data-[state=active]:after:h-0.5 data-[state=active]:after:bg-text"
          >
            {v === "changes" ? "Changes" : "History"}
            {v === "changes" && fileRows.length > 0 ? (
              <span data-testid="scm-changes-count" className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-s3-fill px-1.5 text-ui-xs font-normal text-s3-muted tabular-nums">
                {fileRows.length}
              </span>
            ) : null}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );

  return (
    <div
      data-testid="scm-panel"
      data-project-id={projectId}
      data-state={status === null ? "loading" : status.state}
      data-busy={busy ?? undefined}
      data-tab={tab}
      data-scm-keys=""
      onKeyDown={onPanelKey}
      className="@container flex h-full min-h-0 flex-col overflow-hidden bg-bg text-ui-base text-text"
    >
      <header className="flex h-14 shrink-0 items-stretch border-b border-sidebar-line">
        <h1 className="sr-only">Git</h1>
        <ProjectButton projects={projects} projectId={projectId} projectName={projectName} targets={targets} target={target} onPickProject={onPickProject} onPickTarget={pickTarget} />
        {ok !== null ? (
          <>
            <BranchButton
              header={ok.header}
              busy={busy !== null}
              menu={
                project
                  ? (trigger) => (
                      <ScmBranchMenu
                        trigger={trigger}
                        open={branchesOpen}
                        onOpenChange={openBranches}
                        branches={branches ?? []}
                        loading={branches === null}
                        busy={busy !== null}
                        onSwitch={requestSwitch}
                      />
                    )
                  : null
              }
            />
            {project && sync !== null ? (
              <SyncButton action={sync} busy={busy === "push" || busy === "pull" || busy === "fetch" || busy === "pull-push"} disabled={sync.kind === "fetch" ? busy !== null : readOnly} onRun={runSync} />
            ) : null}
            <HeaderTabs tab={tab} counts={{ pr: prCount, issues: issueCount }} onTab={setTab} />
          </>
        ) : null}
      </header>

      {ok !== null && offline !== null ? (
        <GitBanner data-testid="scm-offline" icon="cloud" {...offlineText(offline, ok.header.ahead)}>
          <Button type="button" variant="ghost" data-testid="scm-offline-retry" className={cn(BANNER_BUTTON, FILLED)} disabled={busy !== null} onClick={() => void fetchNow()}>
            {busy === "fetch" ? <Spinner className="size-icon-sm" /> : <Icon name="refresh" size="sm" />}
            Try now
          </Button>
        </GitBanner>
      ) : ok !== null && behind ? (
        <GitBanner data-testid="scm-behind-banner" icon="warning" {...behindText(ok.header)} detail={details ? pushFailed : null}>
          {pushFailed === null ? null : (
            <Button type="button" variant="quiet" data-testid="scm-push-details" aria-expanded={details} className={BANNER_BUTTON} onClick={() => setDetails((d) => !d)}>
              Details
            </Button>
          )}
          <Button type="button" data-testid="scm-pull-push" className={BANNER_BUTTON} disabled={readOnly} onClick={() => void pullAndPush()}>
            {busy === "pull-push" ? <Spinner className="size-icon-sm" /> : null}
            Pull and push
          </Button>
        </GitBanner>
      ) : ok !== null && ok.operation !== undefined && !mergeOpen && conflicts !== null ? (
        // Stopped with nothing to resolve (a rebase at an edit, a merge left uncommitted).
        <GitBanner data-testid="scm-operation" icon="merge" title={mergeWords(conflicts).title} text="No file has conflicts. Finish it, or go back to where the branch was.">
          <Button type="button" variant="quiet" className={BANNER_BUTTON} disabled={readOnly} onClick={() => setCancelling(true)}>
            {mergeWords(conflicts).cancel}
          </Button>
          <Button type="button" className={BANNER_BUTTON} disabled={readOnly} onClick={() => void finishMerge()}>
            {busy === "finish" ? <Spinner className="size-icon-sm" /> : null}
            {mergeWords(conflicts).finish}
          </Button>
        </GitBanner>
      ) : null}
      {ok !== null && project ? <ScmSyncLine git={boardGit} quietError={offline !== null} /> : null}
      {notice !== null ? (
        <div
          data-testid="scm-notice"
          data-kind={notice.kind}
          role="status"
          className={cn("flex shrink-0 items-start gap-2 border-b border-sidebar-line px-4 py-2 text-ui-sm", notice.kind === "error" ? "text-status-danger" : "text-status-success")}
        >
          <Icon name={notice.kind === "error" ? "failed" : "check"} size="sm" className="mt-0.5" />
          <span className="min-w-0 flex-1 break-words whitespace-pre-wrap">{notice.text}</span>
          <Button type="button" variant="quiet" size="icon-xs" aria-label="Close this message" className="size-5" onClick={() => setNotice(null)}>
            <Icon name="close" size="sm" />
          </Button>
        </div>
      ) : null}

      {status === null ? (
        <div className="flex flex-1 items-center justify-center text-text-muted">
          <Spinner />
        </div>
      ) : null}
      {status !== null && status.state !== "ok" ? (
        <EmptyState
          data-testid="scm-unavailable"
          className="flex-1"
          illustration={status.state === "no-git" ? "noResults" : "error"}
          title={status.state === "missing" ? "The folder is gone" : status.state === "unsafe-repo" ? "This repository is not trusted" : "Not a git repository"}
          description={
            status.state === "missing"
              ? "The project's folder is no longer on disk."
              : status.state === "unsafe-repo"
                ? `Its .git is not in a shape the app trusts, so no git command runs here.${status.detail === undefined ? "" : ` ${status.detail}`}`
                : "Run git init in the project's folder to track its changes here."
          }
        />
      ) : null}

      {ok !== null && tab === "branches" ? (
        <GitBranches
          projectId={projectId}
          branches={branches ?? []}
          visible={visible}
          nonce={historyNonce}
          busy={busy !== null || !project}
          onSwitch={requestSwitch}
          onPull={() => void pull()}
          onPush={() => void push()}
          onHistory={(b) => {
            setHistoryOf(b);
            setTab("changes");
            setLeft("history");
          }}
          worktrees={{ worktrees, error: worktreeError, targets, current: target, branches: branches ?? [], busy: busy !== null, onOpen: pickTarget, onPrune: pruneWorktrees, onAdd: addWorktree }}
        />
      ) : null}
      {ok !== null && tab === "pr" ? <GitPullRequests projectId={projectId} visible={visible} branch={ok.header.branch} onOpenCount={setPrCount} onPushed={pushedForPr} /> : null}
      {ok !== null && tab === "issues" ? <GitIssues projectId={projectId} visible={visible} onOpenCount={setIssueCount} /> : null}

      {ok !== null && tab === "changes" && mergeOpen && conflicts !== null ? (
        <MergeScreen
          key={targetValue(target)}
          projectId={projectId}
          target={target}
          state={conflicts}
          message={writeBlock}
          busy={busy}
          readOnly={readOnly}
          onResolve={resolve}
          onAsk={askAgent}
          askLabel={project && askClaude !== null ? "Let Claude resolve the rest" : "Make a card to resolve the rest"}
          onFinish={() => void finishMerge()}
          onCancel={() => setCancelling(true)}
          onUndo={newestOpen === null ? null : { label: newestOpen.label, run: () => void undoEntry(newestOpen.id) }}
        />
      ) : null}
      {ok !== null && tab === "changes" && !mergeOpen && left === "history" ? (
        <ScmHistory
          projectId={projectId}
          target={target}
          branch={historyOf ?? ok.header.branch}
          other={historyOf !== null && historyOf !== ok.header.branch}
          onOwnBranch={() => setHistoryOf(null)}
          nonce={historyNonce}
          tabs={leftTabs}
          revertDisabled={ok.writeBlock ?? (busy !== null ? "Busy" : null)}
          onRevert={revert}
        />
      ) : null}
      {ok !== null && tab === "changes" && !mergeOpen && left === "changes" ? (
        // The files and the commit box, the open file's diff beside them (below them when narrow).
        <div className={SPLIT}>
          <aside className={ASIDE}>
            {leftTabs}
            {writeBlock}
            {ok.truncated ? <p className="shrink-0 border-b border-sidebar-line px-3.5 py-2 text-ui-sm text-status-warning">Too many changes: only the first ones are listed.</p> : null}
            <ScmChangeList
              rows={fileRows}
              readOnly={readOnly}
              selected={selected}
              onSelect={selectRow}
              onStage={(paths) => void stage(paths)}
              onUnstage={(paths) => void unstage(paths)}
              onDiscard={(paths) => setDiscarding(paths)}
              menu={menu}
            />
            <CommitBox
              message={message}
              staged={staged}
              branch={ok.header.branch}
              author={ok.author ?? ""}
              blocked={ok.writeBlock !== null}
              hooksOff={ok.hooks === "off"}
              readOnly={readOnly}
              busy={busy}
              drafting={drafting}
              onMessage={setMessage}
              onKey={onMessageKey}
              onDraft={() => void draft()}
              onCommit={() => void commit()}
            />
          </aside>
          {clean ? (
            <div data-testid="scm-clean" className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-3.5 overflow-auto px-6 py-10 text-center">
              <GitEmptyArt />
              <h2 className="text-ui-headline font-bold">Nothing to commit</h2>
              <span className="-mt-1.5 text-ui-sm text-s3-muted">{cleanText(ok.header)}</span>
            </div>
          ) : selected !== null && diff !== null ? (
            <div data-testid="scm-diff" data-path={diff.file.path} className="flex min-h-80 min-w-0 flex-1 flex-col @2xl:min-h-0">
              <FileHead path={diff.file.path} note={<Counts additions={diff.file.additions} deletions={diff.file.deletions} />}>
                {/* Which side shows: said for screen readers; a file picked in part switches between its two halves. */}
                <span data-testid="scm-diff-side" className="sr-only">
                  {selected.side === "staged" ? "In the commit" : "Working tree"}
                </span>
                {selectedRow?.staged === "some" ? (
                  <SegmentedControl
                    size="sm"
                    aria-label="Which changes"
                    data-testid="scm-diff-sides"
                    value={selected.side}
                    onValueChange={(v) => setSelected({ path: selected.path, side: v as Selected["side"] })}
                  >
                    <SegmentedControlItem value="unstaged">Left out</SegmentedControlItem>
                    <SegmentedControlItem value="staged">In the commit</SegmentedControlItem>
                  </SegmentedControl>
                ) : null}
                <HeadButton icon="splitRight" label="Side by side" data-testid="scm-side-by-side" aria-pressed={diffStyle === "split"} onClick={() => setDiffStyle((d) => (d === "split" ? "unified" : "split"))} />
                {project ? (
                  <HeadButton
                    icon="fileCode"
                    label="Open file"
                    data-testid="scm-open-file"
                    disabled={selectedRow?.change === "deleted"}
                    onClick={() =>
                      void openProjectFile(projectId, diff.file.path).then((opened) => {
                        if (!opened) setNotice({ kind: "error", text: `Could not open ${diff.file.path}` });
                      })
                    }
                  />
                ) : null}
                <HeadButton
                  icon="discard"
                  label="Discard changes"
                  data-testid="scm-diff-discard"
                  disabled={readOnly || selectedRow === undefined || !(selectedRow.groups.includes("changes") || selectedRow.groups.includes("untracked"))}
                  onClick={() => selectedRow !== undefined && setDiscarding(selectedRow.entry.origPath === undefined ? [selectedRow.entry.path] : [selectedRow.entry.path, selectedRow.entry.origPath])}
                />
              </FileHead>
              <div className="min-h-0 flex-1 overflow-auto">
                <ScmDiffView
                  file={diff.file}
                  side={selected.side}
                  diffStyle={diffStyle}
                  parts={parts}
                  untracked={ok.entries.some((e) => e.path === selected.path && e.kind === "untracked")}
                  readOnly={readOnly}
                  onAction={onLinesAction}
                />
              </div>
            </div>
          ) : (
            <div className="hidden min-h-0 flex-1 items-center justify-center text-ui-sm text-s3-muted @2xl:flex">{selected === null ? "Pick a file to see its changes." : <Spinner />}</div>
          )}
        </div>
      ) : null}

      <ConfirmDialog
        open={cancelling}
        title={conflicts === null ? "Cancel the merge?" : mergeWords(conflicts).cancelTitle}
        description="The branch goes back to where it was before. What you resolved here is lost."
        confirmLabel={(conflicts === null ? null : mergeWords(conflicts).cancel) ?? "Cancel merge"}
        cancelLabel="Keep going"
        danger
        busy={busy === "cancel"}
        testId="scm-merge-cancel-confirm"
        onConfirm={() => void cancelMerge()}
        onCancel={() => setCancelling(false)}
      />
      <UndoSyncDialog
        projectId={projectId}
        branch={boardGit?.status.state === "branch" ? boardGit.status.branch : "the branch"}
        open={undoingSync}
        onClose={() => setUndoingSync(false)}
        onUndone={() => void refresh()}
      />
      <ConfirmDialog
        open={discarding !== null}
        title="Discard changes"
        description={discardConfirmText(discarding?.length ?? 0)}
        confirmLabel="Discard"
        danger
        busy={busy === "discard"}
        testId="scm-discard-confirm"
        onConfirm={() => discarding !== null && void discard(discarding)}
        onCancel={() => setDiscarding(null)}
      />
      <ConfirmDialog
        open={discardLines !== null}
        title="Discard lines"
        description={discardLines === null ? "" : `Discard ${discardLines.what === "hunk" ? "this hunk" : discardLines.what} in ${selected?.path ?? "this file"}? You can undo this.`}
        confirmLabel="Discard"
        danger
        busy={busy === "discard"}
        testId="scm-discard-lines-confirm"
        onConfirm={() => {
          if (discardLines === null) return;
          void applyLines(discardLines).then(() => setDiscardLines(null));
        }}
        onCancel={() => setDiscardLines(null)}
      />
      <ConfirmDialog
        open={pendingDraft !== null}
        title="Replace your message?"
        description={pendingDraft ?? ""}
        confirmLabel="Replace"
        testId="scm-draft-confirm"
        onConfirm={() => {
          if (pendingDraft !== null) setMessage(pendingDraft);
          setPendingDraft(null);
        }}
        onCancel={() => setPendingDraft(null)}
      />
      <ConfirmDialog
        open={switching !== null}
        title={switching?.create === true ? "Create branch" : "Switch branch"}
        description={ok === null || switching === null ? "" : switchConfirmText(ok.queuedMerges, ok.header.branch ?? "this branch")}
        confirmLabel={switching?.create === true ? "Create and switch" : "Switch"}
        busy={busy === "switch" || busy === "create"}
        testId="scm-switch-confirm"
        onConfirm={() => switching !== null && void doSwitch(switching.branch, switching.create)}
        onCancel={() => setSwitching(null)}
      />
    </div>
  );
}

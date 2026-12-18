import {
  type LineSelection,
  SCM_POLL_MS,
  type ScmBranchHeader,
  type ScmBranch,
  type ScmCardTarget,
  type ScmConflictSides,
  type ScmConflictState,
  type ScmFileDiffResult,
  type ScmResolution,
  type ScmStatus,
  type ScmTarget,
  type ScmUndoEntry,
  type ScmWorktree,
} from "@aftermath/contracts";
import { type KeyboardEvent, lazy, type ReactNode, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon, type IconName } from "@/components/ui/icon";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { ListItem } from "@/components/ui/list-item";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { CollapsibleSection } from "@/components/ui/section";
import { SegmentedControl, SegmentedControlItem, Tabs, TabsList, TabsTrigger } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { StatusBadge } from "@/components/ui/status";
import { Textarea } from "@/components/ui/textarea";
import { TintedIcon } from "@/components/ui/tinted-icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useBoard } from "@/data/board";
import { call } from "@/data/connection";
import { refreshProjectGit } from "@/data/project-git";
import { useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import type { DiffStyle } from "@/review/file-diff";
import { GitBranches } from "./git-branches";
import { GitEmptyArt } from "./git-empty";
import { FileIcon, FilePath } from "./git-file";
import { GitIssues } from "./git-issues";
import { GitPullRequests } from "./git-pull-requests";
import { joinMessage, messageParts } from "./git-view";
import { GitWorktrees } from "./git-worktrees";
import { PrCard } from "./pr-card";
import { ScmBranchMenu } from "./scm-branch-menu";
import { ScmDiffView, type SelectionAction } from "./scm-diff-view";
import { ScmChangeList } from "./scm-change-list";
import { ScmHistory } from "./scm-history";
import { conflictCardText, landDraft } from "./scm-part2-view";
import { onScmReveal, type ScmReveal, takeScmReveal } from "./scm-reveal";
import { ScmSyncLine } from "./scm-sync-line";
import { SCM_KEYS, scmKeyAction } from "./scm-keys";
import { diffOfSelected, type ScmSelected } from "./selected-diff";
import { agoText, cleanText, type ScmFileRow, discardConfirmText, errorText, fileRowsOf, groupsOf, headerText, pushLabel, stagedCount, switchConfirmText } from "./scm-view";
import { fetchedText } from "@/board/git-line";

/*
 * UI v3 Git page (GitSlack.dc.html), one project's git in tabs: Changes · History · Branches ·
 * Worktrees · Pull requests · Issues. The header names the page, picks the repository (or one of
 * its cards' worktrees), and carries the branch chip (switch or create) with Pull, Push / Publish,
 * Fetch and Undo. It grew out of the Source Control panel (Git panel §8, UI 2) and the UI v2 Pull
 * requests screen; their behaviour is unchanged: the status re-reads on open, on window focus,
 * every `SCM_POLL_MS` while shown and after every action, and every refusal shows in the server's
 * own words. Changes: the files by group beside the selected file's diff, the commit box under
 * them; a clean tree is "Nothing to commit".
 */

const PROJECT: ScmTarget = { kind: "project" };

type Selected = ScmSelected;
type LinesRequest = { readonly action: SelectionAction; readonly selection: LineSelection; readonly what: string };

/** Part 2 §S8: the merge editor is its own chunk, loaded when a conflict is opened. */
const ConflictEditor = lazy(() => import("./conflict-editor"));
type Notice = { readonly kind: "ok" | "error"; readonly text: string };

/** The page's tabs; `pr` keeps the Source Control panel's id for its PR view (`scm-tab-pr`). */
export type GitTab = "changes" | "history" | "branches" | "worktrees" | "pr" | "issues";
export const GIT_TABS: ReadonlyArray<{ readonly value: GitTab; readonly label: string; readonly icon: IconName }> = [
  { value: "changes", label: "Changes", icon: "diff" },
  { value: "history", label: "History", icon: "history" },
  { value: "branches", label: "Branches", icon: "branch" },
  { value: "worktrees", label: "Worktrees", icon: "worktrees" },
  { value: "pr", label: "Pull requests", icon: "pullRequest" },
  { value: "issues", label: "Issues", icon: "issue" },
];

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
  const [recentOpen, setRecentOpen] = useState(false);
  const [discardLines, setDiscardLines] = useState<LinesRequest | null>(null);
  const [drafting, setDrafting] = useState(false);
  const [pendingDraft, setPendingDraft] = useState<string | null>(null);
  const [prNonce, setPrNonce] = useState(0);
  const [historyNonce, setHistoryNonce] = useState(0);
  const [conflicts, setConflicts] = useState<ScmConflictState | null>(null);
  const [conflictSides, setConflictSides] = useState<ScmConflictSides | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [discarding, setDiscarding] = useState<ReadonlyArray<string> | null>(null);
  const [branchesOpen, setBranchesOpen] = useState(false);
  const [branches, setBranches] = useState<ReadonlyArray<ScmBranch> | null>(null);
  const [worktrees, setWorktrees] = useState<ReadonlyArray<ScmWorktree> | null>(null);
  const [worktreeError, setWorktreeError] = useState<string | null>(null);
  const [branchCount, setBranchCount] = useState<number | null>(null);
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
  /** The box as it is now (a ✨ draft lands seconds later; text typed meanwhile must not be lost). */
  /** A conflict's sides are being read: the first file is not picked meanwhile. */
  const conflictOpening = useRef(false);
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
    setConflictSides(null);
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
    // The tab counts the local branches the tab lists (card branches included).
    void call((c) => c.ScmBranchDetails({ projectId })).then((r) => {
      if (alive && r.ok) setBranchCount(r.value.branches.filter((b) => !b.remote).length);
    });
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
    if (tab === "branches") void loadBranches();
    if (tab === "worktrees") void loadWorktrees(true);
  }, [tab, visible, loadBranches, loadWorktrees]);

  const onBranchCounts = useCallback((c: { readonly local: number }) => setBranchCount(c.local), []);
  const ok = status?.state === "ok" ? status : null;
  const groups = useMemo(() => (ok === null ? [] : groupsOf(ok.entries)), [ok]);
  const fileRows = useMemo(() => (ok === null ? [] : fileRowsOf(ok.entries)), [ok]);

  // A reveal asked before this page mounted, and every one asked while it is.
  useEffect(() => {
    const take = () => {
      const r = takeScmReveal(projectId);
      if (r === null) return;
      setTab("changes");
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
  const conflictPaths = useMemo(() => (ok === null ? "" : ok.entries.filter((e) => e.kind === "unmerged").map((e) => e.path).join("\0")), [ok]);

  // Part 2 §S8: what is being merged, re-read whenever the conflicted files change.
  useEffect(() => {
    if (conflictPaths === "") {
      setConflicts(null);
      setConflictSides(null);
      return;
    }
    let alive = true;
    void call((c) => c.ScmConflicts({ projectId, target })).then((r) => {
      if (alive && r.ok) setConflicts(r.value);
    });
    return () => {
      alive = false;
    };
  }, [projectId, target, conflictPaths]);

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
    if (reveal !== null || conflictSides !== null || conflictOpening.current) return;
    if (selected !== null && selectedStillListed) return;
    // Staged or unstaged: the file is followed to its other side.
    const moved = selected === null ? undefined : groups.flatMap((g) => g.rows).find((r) => r.entry.path === selected.path && r.group !== "conflicts");
    if (moved !== undefined) {
      setSelected({ path: moved.entry.path, side: moved.side });
      return;
    }
    const first = fileRows.find((r) => r.change !== "conflicted");
    setSelected(first === undefined ? null : { path: first.entry.path, side: first.side });
  }, [groups, fileRows, selected, selectedStillListed, reveal, conflictSides]);

  /** Runs one write, then refreshes; a refusal shows as the server said it. */
  const act = useCallback(
    async <A,>(label: string, run: () => Promise<{ ok: true; value: A } | { ok: false; error: unknown }>, done?: (a: A) => string | null) => {
      setBusy(label);
      setNotice(null);
      try {
        const r = await run();
        if (r.ok) {
          const text = done?.(r.value) ?? null;
          if (text !== null) setNotice({ kind: "ok", text });
        } else setNotice({ kind: "error", text: errorText(r.error) });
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
  // The board header's "Fetch now" (C2 §5) lives here: on a branch tracking a remote, Fetch is the
  // app's own sync fetch (clears a paused background fetch, fast-forwards a clean checkout).
  const boardGit = useBoard(projectId, visible && target.kind === "project").git;
  const syncFetch =
    boardGit !== null && boardGit.status.state === "branch" && boardGit.status.remote !== null && boardGit.status.remote !== ".";
  // `FetchProjectNow` answers ok whether or not git's fetch worked (its outcome reaches the next
  // board snapshot as `fetchError`): no "Fetched" notice here, the sync line says how it went.
  const fetchNow = () =>
    syncFetch
      ? act("fetch", () => call((c) => c.FetchProjectNow({ projectId })), () => null)
      : act("fetch", () => call((c) => c.ScmFetch({ projectId, target })), (r) => r.message);
  const pull = () =>
    act("pull", () => call((c) => c.ScmPull({ projectId, target })), (r) => r.message).then(() => setHistoryNonce((n) => n + 1));
  const push = () =>
    act("push", () => call((c) => c.ScmPush({ projectId, target })), (r) => r.message).then(() => {
      // A push may have made a PR possible, or moved its checks.
      setPrNonce((n) => n + 1);
      setHistoryNonce((n) => n + 1);
    });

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

  const openConflict = async (path: string) => {
    conflictOpening.current = true;
    setSelected(null);
    const r = await call((c) => c.ScmConflictFile({ projectId, target, path }));
    conflictOpening.current = false;
    if (r.ok) setConflictSides(r.value);
    else setNotice({ kind: "error", text: errorText(r.error) });
  };
  const resolve = (path: string, resolution: ScmResolution) =>
    act("resolve", () => call((c) => c.ScmResolve({ projectId, target, path, resolution })), () => `Resolved ${path}`).then((done) => {
      if (done) setConflictSides(null);
    });
  const askAgent = () => {
    if (conflicts === null) return;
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
  const project = target.kind === "project";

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
    if (row.change === "conflicted") {
      void openConflict(row.entry.path);
      return;
    }
    setConflictSides(null);
    // The owner's own pick wins over a reveal still waiting for its status read.
    setReveal(null);
    setSelected({ path: row.entry.path, side: row.side });
  };
  const pickTarget = (t: ScmTarget) => {
    setTarget((cur) => (targetValue(cur) === targetValue(t) ? cur : t));
    setTab("changes");
  };
  const selectedRow = selected === null ? undefined : fileRows.find((r) => r.entry.path === selected.path);
  const cardTarget = target.kind === "card" ? targets.find((t) => t.cardId === target.cardId) : undefined;
  const clean = ok !== null && groups.length === 0 && (conflicts === null || conflicts.files.length === 0);

  const counts: Readonly<Record<GitTab, number | null>> = {
    changes: ok === null ? null : ok.entries.length,
    history: null,
    branches: branchCount,
    worktrees: worktrees?.length ?? null,
    pr: prCount,
    issues: issueCount,
  };

  const recent =
    undo.length > 0 ? (
      <CollapsibleSection data-testid="scm-recent" title={`Recent (${undo.length})`} open={recentOpen} onOpenChange={setRecentOpen}>
        <ul className="flex max-h-48 flex-col overflow-auto p-1">
          {undo.map((u) => (
            <li key={u.id} data-testid="scm-undo-item" data-kind={u.kind} data-undone={u.undone || undefined}>
              <ListItem
                className="py-1.5"
                title={<span className={u.undone ? "text-text-muted line-through" : undefined}>{u.label}</span>}
                trailing={agoText(u.at, now)}
              />
            </li>
          ))}
        </ul>
      </CollapsibleSection>
    ) : null;

  return (
    <div
      data-testid="scm-panel"
      data-project-id={projectId}
      data-state={status === null ? "loading" : status.state}
      data-busy={busy ?? undefined}
      data-tab={tab}
      onKeyDown={onPanelKey}
      className="@container flex h-full min-h-0 flex-col overflow-hidden bg-bg text-ui-base text-text"
    >
      {/* Header (`.s3-head`): the page, its repository, the branch and the sync actions. */}
      <header className="flex h-13 shrink-0 items-center gap-2.5 border-b border-sidebar-line pr-3.5 pl-5">
        <h1 className="text-ui-dialog font-bold whitespace-nowrap">Git</h1>
        <span className="flex-1" />
        <RepoPicker
          projects={projects}
          projectId={projectId}
          projectName={projectName}
          targets={targets}
          target={target}
          cardTitle={cardTarget?.title ?? null}
          onPickProject={onPickProject}
          onPickTarget={pickTarget}
        />
        {ok !== null ? (
          <HeaderActions
            header={ok.header}
            project={project}
            busy={busy}
            readOnly={readOnly}
            branchOpen={branchesOpen}
            undoLabel={newestOpen?.label ?? null}
            onBranch={openBranches}
            onFetch={() => void fetchNow()}
            onPull={() => void pull()}
            onPush={() => void push()}
            onUndo={() => newestOpen !== null && void undoEntry(newestOpen.id)}
            fetched={project && boardGit !== null ? fetchedText(boardGit, now) : null}
            branchMenu={<ScmBranchMenu branches={branches ?? []} busy={busy !== null} onSwitch={requestSwitch} className="border-0 bg-transparent shadow-none" />}
          />
        ) : null}
      </header>

      {ok !== null ? (
        <div className="flex shrink-0 items-end border-b border-sidebar-line pr-3.5">
          <Tabs value={tab} onValueChange={(v) => setTab(v as GitTab)} className="min-w-0 flex-1 gap-0">
            <TabsList variant="underline" aria-label="Git" className="h-10 border-b-0 px-5">
              {GIT_TABS.map((t) => (
                // No TabsContent: each tab's body renders below on its own, so no aria-controls
                // naming a panel that is not in the DOM (axe aria-valid-attr-value).
                <TabsTrigger key={t.value} value={t.value} variant="underline" aria-controls={undefined} data-testid={`scm-tab-${t.value}`}>
                  <Icon name={t.icon} size="md" data-tab-icon={t.icon} />
                  {t.label}
                  {counts[t.value] !== null && counts[t.value] !== 0 ? <span className="text-ui-sm font-normal text-s3-muted tabular-nums">{counts[t.value]}</span> : null}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {project ? (
            <div className="flex h-10 min-w-0 shrink items-center">
              <ScmSyncLine projectId={projectId} git={boardGit} onUndone={() => void refresh()} />
            </div>
          ) : null}
        </div>
      ) : null}
      {notice !== null ? (
        <div
          data-testid="scm-notice"
          data-kind={notice.kind}
          role="status"
          className={cn("flex shrink-0 items-start gap-2 px-5 pt-2.5 text-ui-sm", notice.kind === "error" ? "text-status-danger" : "text-status-success")}
        >
          <Icon name={notice.kind === "error" ? "failed" : "check"} size="sm" className="mt-0.5" />
          <span className="min-w-0 whitespace-pre-wrap break-words">{notice.text}</span>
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
                ? "Its .git is not in a shape the app trusts, so no git command runs here."
                : "Run git init in the project's folder to track its changes here."
          }
        />
      ) : null}

      {ok !== null && tab === "history" ? (
        <ScmHistory
          projectId={projectId}
          target={target}
          nonce={historyNonce}
          revertDisabled={ok.writeBlock ?? (busy !== null ? "Busy" : null)}
          onRevert={revert}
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
          onCounts={onBranchCounts}
        />
      ) : null}
      {ok !== null && tab === "worktrees" ? (
        <GitWorktrees
          projectId={projectId}
          worktrees={worktrees}
          error={worktreeError}
          targets={targets}
          current={target}
          branches={branches ?? []}
          busy={busy !== null}
          onOpen={pickTarget}
          onPrune={pruneWorktrees}
          onAdd={addWorktree}
        />
      ) : null}
      {ok !== null && tab === "pr" ? (
        <GitPullRequests
          projectId={projectId}
          visible={visible}
          onOpenCount={setPrCount}
          thisBranch={
            project ? (
              <div className="shrink-0 px-5 pt-4 pb-4 empty:hidden">
                <PrCard projectId={projectId} visible={visible} nonce={prNonce} readOnly={readOnly} />
              </div>
            ) : null
          }
        />
      ) : null}
      {ok !== null && tab === "issues" ? <GitIssues projectId={projectId} visible={visible} onOpenCount={setIssueCount} /> : null}

      {ok !== null && tab === "changes" ? (
        <>
          {ok.writeBlock !== null ? (
            <div
              data-testid="scm-write-block"
              role="status"
              className="mx-4 mt-3.5 flex shrink-0 items-start gap-2 rounded-xl border border-status-warning-border bg-status-warning-bg px-3 py-2 text-ui-sm text-status-warning"
            >
              <Icon name="lock" size="sm" className="mt-0.5" />
              <span>{ok.writeBlock}</span>
            </div>
          ) : null}
          {clean ? (
            // "Nothing to commit" (VSlackGitEmpty): the whole tab, the Undo list under it.
            <div data-testid="scm-clean" className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3.5 overflow-auto px-6 py-10 text-center">
              <GitEmptyArt />
              <h2 className="text-ui-headline font-bold">Nothing to commit</h2>
              <span className="-mt-1.5 text-ui-sm text-s3-muted">{cleanText(ok.header)}</span>
              {ok.truncated ? null : (
                <Button type="button" variant="outline" size="compact" onClick={() => setTab("history")}>
                  <Icon name="history" size="sm" />
                  View history
                </Button>
              )}
              {recent === null ? null : <div className="w-full max-w-sm pt-4 text-left">{recent}</div>}
            </div>
          ) : (
            // Changes: the files and the commit box, the diff beside them (below them when narrow).
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto px-4 pt-3.5 pb-4 @2xl:flex-row @2xl:overflow-hidden">
              <div className="flex shrink-0 flex-col gap-2.5 @2xl:min-h-0 @2xl:w-82.5">
                {conflicts !== null && conflicts.files.length > 0 ? (
                  <ConflictBanner conflicts={conflicts} busy={busy !== null} onResolve={(p) => void openConflict(p)} onAskAgent={askAgent} />
                ) : null}
                {ok.truncated ? <p className="px-2 text-ui-sm text-status-warning">Too many changes: only the first ones are listed.</p> : null}
                <div className="flex flex-col gap-3 @2xl:min-h-0 @2xl:flex-1">
                  <ScmChangeList
                    rows={fileRows}
                    readOnly={readOnly}
                    selected={selected}
                    onSelect={selectRow}
                    onStage={(paths) => void stage(paths)}
                    onUnstage={(paths) => void unstage(paths)}
                    onDiscard={(paths) => setDiscarding(paths)}
                  />
                  {recent}
                </div>
                <CommitBox
                  message={message}
                  staged={staged}
                  branch={ok.header.branch}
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
              </div>

              {conflictSides !== null ? (
                <div className="min-h-0 min-w-0 flex-1 overflow-auto rounded-card bg-surface shadow-hairline">
                  <Suspense
                    fallback={
                      <div className="flex justify-center p-6 text-text-muted">
                        <Spinner />
                      </div>
                    }
                  >
                    <ConflictEditor
                      sides={conflictSides}
                      operation={conflicts?.operation ?? null}
                      readOnly={readOnly}
                      onResolve={(r) => void resolve(conflictSides.path, r)}
                      onClose={() => setConflictSides(null)}
                    />
                  </Suspense>
                </div>
              ) : selected !== null && diff !== null ? (
                <div
                  data-testid="scm-diff"
                  data-path={diff.file.path}
                  className="@container/diff flex min-w-0 flex-col overflow-hidden rounded-card bg-surface shadow-hairline @2xl:min-h-0 @2xl:flex-1"
                >
                  <div className="flex h-10 shrink-0 items-center gap-2.5 border-b border-sidebar-line pr-2.5 pl-3.5 text-ui-sm">
                    <span className="min-w-0 flex-1 truncate font-mono text-text" title={diff.file.path}>
                      {diff.file.path}
                    </span>
                    {diff.file.additions !== null ? (
                      <span className="sr-only shrink-0 font-mono text-s3-muted tabular-nums @md/diff:not-sr-only">
                        +{diff.file.additions} −{diff.file.deletions ?? 0}
                      </span>
                    ) : null}
                    {/* Which side shows: said for screen readers; a file staged in part switches between its two halves. */}
                    <span data-testid="scm-diff-side" className="sr-only">
                      {selected.side === "staged" ? "Staged" : "Working tree"}
                    </span>
                    {selectedRow?.staged === "some" ? (
                      <SegmentedControl
                        size="sm"
                        aria-label="Which changes"
                        data-testid="scm-diff-sides"
                        value={selected.side}
                        onValueChange={(v) => setSelected({ path: selected.path, side: v as Selected["side"] })}
                      >
                        <SegmentedControlItem value="unstaged">Not staged</SegmentedControlItem>
                        <SegmentedControlItem value="staged">Staged</SegmentedControlItem>
                      </SegmentedControl>
                    ) : null}
                    <SegmentedControl size="sm" aria-label="Diff layout" value={diffStyle} onValueChange={(v) => setDiffStyle(v as DiffStyle)}>
                      <SegmentedControlItem value="unified">Unified</SegmentedControlItem>
                      <SegmentedControlItem value="split">Split</SegmentedControlItem>
                    </SegmentedControl>
                  </div>
                  <div className="min-h-0 flex-1 overflow-auto">
                    <ScmDiffView
                      file={diff.file}
                      side={selected.side}
                      diffStyle={diffStyle}
                      untracked={ok.entries.some((e) => e.path === selected.path && e.kind === "untracked")}
                      readOnly={readOnly}
                      onAction={onLinesAction}
                    />
                  </div>
                </div>
              ) : (
                <div className="hidden min-h-0 flex-1 items-center justify-center rounded-card bg-surface text-ui-sm text-s3-muted shadow-hairline @2xl:flex">
                  {selected === null ? "Pick a file to see its changes." : <Spinner />}
                </div>
              )}
            </div>
          )}
        </>
      ) : null}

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

/** A split chip (`.s3-chip` with a caret-up-down segment): the label left, the picker right. */
function SplitChip({ children, picker }: { readonly children: ReactNode; readonly picker: ReactNode }) {
  return (
    <span className="flex h-7 min-w-0 items-center rounded-md bg-s3-fill">
      {children}
      <span aria-hidden="true" className="h-4 w-px shrink-0 bg-sidebar-line" />
      {picker}
    </span>
  );
}

/** The repository chip: every project of the workspace, and the project's card worktrees. */
function RepoPicker({
  projects,
  projectId,
  projectName,
  targets,
  target,
  cardTitle,
  onPickProject,
  onPickTarget,
}: {
  readonly projects: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly projectId: string;
  readonly projectName: string;
  readonly targets: ReadonlyArray<ScmCardTarget>;
  readonly target: ScmTarget;
  readonly cardTitle: string | null;
  readonly onPickProject: (id: string) => void;
  readonly onPickTarget: (t: ScmTarget) => void;
}) {
  const value = target.kind === "project" ? `project:${projectId}` : `card:${target.cardId}`;
  const pick = (v: string) => {
    if (v.startsWith("card:")) onPickTarget({ kind: "card", cardId: v.slice(5) });
    else {
      const id = v.slice(8);
      if (id === projectId) onPickTarget(PROJECT);
      else onPickProject(id);
    }
  };
  return (
    <DropdownMenu>
      <SplitChip
        picker={
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="icon-compact" data-testid="scm-target" aria-label="Pick a repository" className="h-7 w-6.5 rounded-md text-s3-muted">
              <Icon name="chevronUpDown" size="sm" />
            </Button>
          </DropdownMenuTrigger>
        }
      >
        <span data-testid="git-repo" className="flex h-7 min-w-0 items-center gap-1.5 px-2.5 text-ui-sm text-text">
          <Icon name={target.kind === "project" ? "folder" : "worktree"} size="sm" className="text-s3-muted" />
          <span className="max-w-40 truncate">{projectName}</span>
          {cardTitle !== null ? <span className="max-w-40 truncate text-s3-muted">· {cardTitle}</span> : null}
        </span>
      </SplitChip>
      <DropdownMenuContent align="end" className="min-w-56">
        <DropdownMenuRadioGroup value={value} onValueChange={pick}>
          {projects.map((p) => (
            <DropdownMenuRadioItem key={p.id} value={`project:${p.id}`} data-testid="git-repo-item" data-project-id={p.id}>
              {p.name}
            </DropdownMenuRadioItem>
          ))}
          {targets.length > 0 ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-ui-xs font-normal text-text-muted">Card worktrees</DropdownMenuLabel>
              {targets.map((t) => (
                <DropdownMenuRadioItem key={t.cardId} value={`card:${t.cardId}`} data-testid="git-repo-card" data-card-id={t.cardId}>
                  <span className="min-w-0 truncate">
                    {t.title}
                    <span className="text-text-muted">
                      {" "}
                      · {t.column}
                      {t.running ? " · running" : ""}
                    </span>
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </>
          ) : null}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Tip({ label, keys, children }: { readonly label: string; readonly keys?: ReadonlyArray<string>; readonly children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent className="flex items-center gap-2">
        {label}
        {keys === undefined ? null : (
          <KbdGroup>
            {keys.map((k) => (
              <Kbd key={k}>{k}</Kbd>
            ))}
          </KbdGroup>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

/** The header's branch chip (switch or create) and Pull, Push / Publish, Fetch and Undo. */
function HeaderActions({
  header,
  project,
  busy,
  readOnly,
  branchOpen,
  undoLabel,
  onBranch,
  onFetch,
  onPull,
  onPush,
  onUndo,
  branchMenu,
  fetched,
}: {
  readonly header: ScmBranchHeader;
  /** The project checkout (branches, fetch, pull and push are its own; a card worktree only commits). */
  readonly project: boolean;
  readonly busy: string | null;
  readonly readOnly: boolean;
  readonly branchOpen: boolean;
  readonly undoLabel: string | null;
  readonly onBranch: (open: boolean) => void;
  readonly onFetch: () => void;
  readonly onPull: () => void;
  readonly onPush: () => void;
  readonly onUndo: () => void;
  readonly branchMenu: ReactNode;
  /** "fetched 2 min ago" (the Fetch button's tooltip). */
  readonly fetched: string | null;
}) {
  const branch = header.branch ?? (header.oid === null ? "detached" : `detached ${header.oid.slice(0, 7)}`);
  const unpublished = header.branch !== null && header.oid !== null && (header.upstream === null || header.upstreamGone);
  const publish = pushLabel(header) === "Publish";
  const icon = (name: IconName, on: boolean) => (on ? <Spinner className="size-icon-sm" /> : <Icon name={name} size="sm" />);
  return (
    <>
      <span data-testid="scm-header" className="sr-only">
        {headerText(header)}
      </span>
      {project ? (
        <Popover open={branchOpen} onOpenChange={onBranch}>
          <SplitChip
            picker={
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-compact"
                  data-testid="scm-branch-button"
                  data-state={branchOpen ? "on" : "off"}
                  aria-label="Switch or create a branch"
                  aria-expanded={branchOpen}
                  disabled={busy !== null}
                  className="h-7 w-6.5 rounded-md text-s3-muted"
                >
                  <Icon name="chevronUpDown" size="sm" />
                </Button>
              </PopoverTrigger>
            }
          >
            <span className="flex h-7 min-w-0 items-center gap-1.5 px-2.5 text-ui-sm text-text">
              <Icon name="branch" size="sm" className="text-s3-muted" />
              <span className="max-w-48 truncate font-mono">{branch}</span>
            </span>
          </SplitChip>
          <PopoverContent align="end" className="w-80 p-0">
            {branchMenu}
          </PopoverContent>
        </Popover>
      ) : (
        <span className="flex h-7 min-w-0 items-center gap-1.5 rounded-md bg-s3-fill px-2.5 text-ui-sm text-text">
          <Icon name="branch" size="sm" className="text-s3-muted" />
          <span className="max-w-48 truncate font-mono">{branch}</span>
        </span>
      )}
      {unpublished ? (
        <StatusBadge data-testid="scm-unpublished" tone={header.upstreamGone ? "warning" : "neutral"}>
          <Icon name={header.upstreamGone ? "cloudOff" : "cloud"} />
          {header.upstreamGone ? "Upstream gone" : "Not published"}
        </StatusBadge>
      ) : null}
      {project ? (
        <>
          <Tip label={header.behind > 0 ? `Pull ${header.behind}` : "Pull"} keys={SCM_KEYS.pull}>
            <Button type="button" variant="outline" size="compact" data-testid="scm-pull" data-busy={busy === "pull" || undefined} disabled={readOnly} onClick={onPull}>
              {icon("pull", busy === "pull")}
              Pull
              {header.behind > 0 && !unpublished ? (
                <span data-testid="scm-behind" aria-label={`${header.behind} to pull`} className="tabular-nums">
                  {header.behind}
                </span>
              ) : null}
            </Button>
          </Tip>
          <Tip label={publish ? "Publish the branch" : header.ahead > 0 ? `Push ${header.ahead}` : "Push"} keys={SCM_KEYS.push}>
            <Button
              type="button"
              variant="outline"
              size="compact"
              data-testid="scm-push"
              data-busy={busy === "push" || undefined}
              disabled={readOnly || header.branch === null || header.oid === null}
              onClick={onPush}
            >
              {icon(publish ? "publish" : "push", busy === "push")}
              {publish ? "Publish" : "Push"}
              {header.ahead > 0 && !unpublished ? (
                <span data-testid="scm-ahead" aria-label={`${header.ahead} to push`} className="tabular-nums">
                  {header.ahead}
                </span>
              ) : null}
            </Button>
          </Tip>
          <Tip label={fetched === null ? "Fetch" : `Fetch · ${fetched}`} keys={SCM_KEYS.fetch}>
            <Button type="button" variant="quiet" size="icon-compact" data-testid="scm-fetch" data-busy={busy === "fetch" || undefined} aria-label="Fetch" disabled={busy !== null} onClick={onFetch}>
              {busy === "fetch" ? <Spinner /> : <Icon name="refresh" className="text-s3-muted" />}
            </Button>
          </Tip>
        </>
      ) : null}
      {undoLabel === null ? null : (
      <Tip label={`Undo: ${undoLabel}`}>
        <Button
          type="button"
          variant="quiet"
          size="icon-compact"
          data-testid="scm-undo"
          data-busy={busy === "undo" || undefined}
          aria-label={undoLabel === null ? "Nothing to undo" : `Undo: ${undoLabel}`}
          disabled={readOnly || undoLabel === null}
          onClick={onUndo}
        >
          {busy === "undo" ? <Spinner /> : <Icon name="discard" className="text-s3-muted" />}
        </Button>
      </Tip>
      )}
    </>
  );
}

/**
 * The commit box under the files (GitSlack.dc.html): the summary line in weight, the description
 * muted under it, ✨ Draft at the summary's end, and "Commit 3 files to `main`".
 */
function CommitBox({
  message,
  staged,
  branch,
  blocked,
  hooksOff,
  readOnly,
  busy,
  drafting,
  onMessage,
  onKey,
  onDraft,
  onCommit,
}: {
  readonly message: string;
  readonly staged: number;
  readonly branch: string | null;
  readonly blocked: boolean;
  readonly hooksOff: boolean;
  readonly readOnly: boolean;
  readonly busy: string | null;
  readonly drafting: boolean;
  readonly onMessage: (m: string) => void;
  readonly onKey: (e: KeyboardEvent<HTMLElement>) => void;
  readonly onDraft: () => void;
  readonly onCommit: () => void;
}) {
  const { summary, body } = messageParts(message);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const files = staged === 0 ? "Commit" : `Commit ${staged} ${staged === 1 ? "file" : "files"}`;
  return (
    <div data-testid="scm-commit-card" className="flex shrink-0 flex-col gap-2 rounded-xl bg-surface p-3 shadow-hairline">
      <div className="flex items-center gap-2">
        <input
          data-testid="scm-message"
          aria-label="Commit summary"
          placeholder={staged > 0 ? `Summary of ${staged} staged file${staged === 1 ? "" : "s"}` : "Summary"}
          value={summary}
          disabled={blocked}
          onChange={(e) => onMessage(joinMessage(e.target.value.replace(/\n/g, " "), body))}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              bodyRef.current?.focus();
              return;
            }
            onKey(e);
          }}
          className="h-6 min-w-0 flex-1 bg-transparent text-ui-md font-semibold text-text outline-none placeholder:font-normal placeholder:text-s3-muted"
        />
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="quiet"
              size="icon-xs"
              data-testid="scm-draft"
              aria-label={drafting ? "Drafting…" : "Draft a message"}
              disabled={blocked || staged === 0 || drafting || busy !== null}
              onClick={onDraft}
              className="size-6 text-s3-muted"
            >
              {drafting ? <Spinner className="size-icon-sm" /> : <Icon name="ai" size="sm" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{staged === 0 ? "Stage some changes first" : "Draft a message from the staged changes"}</TooltipContent>
        </Tooltip>
      </div>
      <Textarea
        ref={bodyRef}
        data-testid="scm-message-body"
        aria-label="Commit description"
        placeholder="Description"
        value={body}
        disabled={blocked}
        onChange={(e) => onMessage(joinMessage(summary, e.target.value))}
        onKeyDown={onKey}
        rows={3}
        className="max-h-40 min-h-14 resize-none border-0 bg-transparent p-0 text-ui-sm leading-relaxed text-s3-muted shadow-none focus-visible:ring-0 dark:bg-transparent"
      />
      {hooksOff ? <span className="text-ui-sm text-s3-muted">Git hooks don't run in card worktrees.</span> : null}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button type="button" data-testid="scm-commit" className="h-8.5 w-full rounded-lg text-ui-sm font-semibold" disabled={readOnly || staged === 0 || summary.trim() === ""} onClick={onCommit}>
            {busy === "commit" ? <Spinner className="size-icon-sm" /> : null}
            <span className="min-w-0 truncate">
              {busy === "commit" ? (
                "Committing…"
              ) : (
                <>
                  {files}
                  {branch === null ? null : (
                    <>
                      {" to "}
                      <span className="font-mono font-medium">{branch}</span>
                    </>
                  )}
                </>
              )}
            </span>
          </Button>
        </TooltipTrigger>
        <TooltipContent className="flex items-center gap-2">
          {staged === 0 ? "Stage some changes first" : "Commit the staged changes"}
          <KbdGroup>
            <Kbd>⌘</Kbd>
            <Kbd>↩</Kbd>
          </KbdGroup>
        </TooltipContent>
      </Tooltip>
    </div>
  );
}

/** Part 2 §S8: what is being merged, each conflicted file with Resolve, and Ask an agent. */
function ConflictBanner({
  conflicts,
  busy,
  onResolve,
  onAskAgent,
}: {
  readonly conflicts: ScmConflictState;
  readonly busy: boolean;
  readonly onResolve: (path: string) => void;
  readonly onAskAgent: () => void;
}) {
  return (
    <div data-testid="scm-conflict-banner" role="alert" className="flex shrink-0 flex-col gap-2 rounded-xl border border-status-danger-border bg-status-danger-bg p-3">
      <div className="flex items-center gap-2 text-ui-base font-medium text-status-danger">
        <TintedIcon name="warning" hue="orange" size="sm" />
        <span className="min-w-0 flex-1">
          {conflicts.operation === null ? "Conflicts" : `${conflicts.operation[0]?.toUpperCase()}${conflicts.operation.slice(1)}`}
          {conflicts.otherLabel !== null ? `: ${conflicts.otherLabel}` : ""} · {conflicts.files.length} conflicted file
          {conflicts.files.length === 1 ? "" : "s"}
        </span>
      </div>
      <ul className="flex flex-col">
        {conflicts.files.map((f) => (
          <li key={f.path} className="flex items-center gap-2">
            <ListItem
              className="px-0 py-1.5"
              icon={<FileIcon path={f.path} />}
              title={<FilePath path={f.path} />}
              trailing={
                <Button type="button" size="xs" variant="secondary" data-testid="scm-conflict-resolve" data-path={f.path} disabled={busy} onClick={() => onResolve(f.path)}>
                  Resolve
                </Button>
              }
            />
          </li>
        ))}
      </ul>
      <Button type="button" size="xs" variant="ghost" data-testid="scm-ask-agent" className="self-start" disabled={busy} onClick={onAskAgent}>
        <Icon name="ai" size="sm" />
        Ask an agent to resolve
      </Button>
    </div>
  );
}

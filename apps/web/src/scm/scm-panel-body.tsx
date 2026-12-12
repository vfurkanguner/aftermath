import {
  type LineSelection,
  SCM_POLL_MS,
  type ScmBranch,
  type ScmCardTarget,
  type ScmConflictSides,
  type ScmConflictState,
  type ScmFileDiffResult,
  type ScmResolution,
  type ScmStatus,
  type ScmTarget,
  type ScmUndoEntry,
} from "@aftermath/contracts";
import { type KeyboardEvent, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { ListItem } from "@/components/ui/list-item";
import { CollapsibleSection } from "@/components/ui/section";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { TintedIcon } from "@/components/ui/tinted-icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useBoard } from "@/data/board";
import { call } from "@/data/connection";
import { refreshProjectGit } from "@/data/project-git";
import { ChangeBadge, FileIcon, FilePath } from "./git-file";
import { changeOfDiffStatus } from "./git-status";
import { PrCard } from "./pr-card";
import { ScmBranchMenu } from "./scm-branch-menu";
import { ScmDiffView, type SelectionAction } from "./scm-diff-view";
import { ScmGroupSection } from "./scm-file-row";
import { ScmHistory } from "./scm-history";
import { conflictCardText, landDraft } from "./scm-part2-view";
import { ScmSyncLine } from "./scm-sync-line";
import { diffOfSelected, type ScmSelected } from "./selected-diff";
import { onScmReveal, type ScmReveal, takeScmReveal } from "./scm-reveal";
import { scmKeyAction, ScmToolbar } from "./scm-toolbar";
import {
  agoText,
  discardConfirmText,
  errorText,
  groupsOf,
  stagedCount,
  switchConfirmText,
} from "./scm-view";

/*
 * Git panel §8, redesigned by UI 2 (2026-12-08): the Source Control panel, opened from the
 * sidebar. A toolbar (branch picker, ahead/behind, Fetch / Pull / Push, Undo), the project's sync
 * line, then Changes · History · Pull request. Changes: the commit card, the groups as sections of
 * file rows, the selected file's diff beside them (below them when the panel is narrow), and the
 * Undo stack ("Recent"). Re-reads on open, on window focus, every `SCM_POLL_MS` while visible and
 * after every action. Every write's refusal comes back as the server's own words.
 */

const PROJECT: ScmTarget = { kind: "project" };

type Selected = ScmSelected;
type LinesRequest = { readonly action: SelectionAction; readonly selection: LineSelection; readonly what: string };

/** Part 2 §S8: the merge editor is its own chunk, loaded when a conflict is opened. */
const ConflictEditor = lazy(() => import("./conflict-editor"));
type Notice = { readonly kind: "ok" | "error"; readonly text: string };
type View = "changes" | "history" | "pr";

const targetValue = (t: ScmTarget): string => (t.kind === "project" ? "project" : `card:${t.cardId}`);
const targetOf = (value: string): ScmTarget => (value.startsWith("card:") ? { kind: "card", cardId: value.slice(5) } : PROJECT);

export function ScmPanelBody({ projectId, visible }: { projectId: string; visible: boolean }) {
  const [target, setTarget] = useState<ScmTarget>(PROJECT);
  const [status, setStatus] = useState<ScmStatus | null>(null);
  const [targets, setTargets] = useState<ReadonlyArray<ScmCardTarget>>([]);
  const [undo, setUndo] = useState<ReadonlyArray<ScmUndoEntry>>([]);
  const [selected, setSelected] = useState<Selected | null>(null);
  // The last diff read, with the row it was read for (`diffOfSelected`).
  const [loadedDiff, setLoadedDiff] = useState<{ readonly for: Selected; readonly result: ScmFileDiffResult } | null>(null);
  const diff = diffOfSelected(loadedDiff, selected);
  const [view, setView] = useState<View>("changes");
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
  const [branches, setBranches] = useState<ReadonlyArray<ScmBranch>>([]);
  const [newBranch, setNewBranch] = useState("");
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

  const ok = status?.state === "ok" ? status : null;
  const groups = useMemo(() => (ok === null ? [] : groupsOf(ok.entries)), [ok]);

  // A reveal asked before this body mounted, and every one asked while it is.
  useEffect(() => {
    const take = () => {
      const r = takeScmReveal(projectId);
      if (r === null) return;
      setView("changes");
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
        // Busy until the panel shows the state after the action (the Undo list included).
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
      if (done) setMessage("");
    });
  const undoEntry = (id: number) => act("undo", () => call((c) => c.ScmUndo({ projectId, target, id })), () => "Undone");
  // The board header's "Fetch now" (C2 §5) lives here now: on a branch tracking a remote, Fetch is
  // the app's own sync fetch (clears a paused background fetch, fast-forwards a clean checkout).
  const boardGit = useBoard(projectId, visible && target.kind === "project").git;
  const syncFetch =
    boardGit !== null && boardGit.status.state === "branch" && boardGit.status.remote !== null && boardGit.status.remote !== ".";
  // `FetchProjectNow` answers ok whether or not git's fetch worked (its outcome reaches the next
  // board snapshot as `fetchError`): no "Fetched" notice here, the sync line below says how it went.
  const fetchNow = () =>
    syncFetch
      ? act("fetch", () => call((c) => c.FetchProjectNow({ projectId })), () => null)
      : act("fetch", () => call((c) => c.ScmFetch({ projectId, target })), (r) => r.message);
  const pull = () => act("pull", () => call((c) => c.ScmPull({ projectId, target })), (r) => r.message);
  const push = () =>
    act("push", () => call((c) => c.ScmPush({ projectId, target })), (r) => r.message).then(() => {
      // A push may have made a PR possible, or moved its checks.
      setPrNonce((n) => n + 1);
      setHistoryNonce((n) => n + 1);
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
    setSelected(null);
    const r = await call((c) => c.ScmConflictFile({ projectId, target, path }));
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

  const openBranches = async () => {
    setBranchesOpen((o) => !o);
    const r = await call((c) => c.ScmBranches({ projectId }));
    if (r.ok) setBranches(r.value);
  };
  const doSwitch = (branch: string, create: boolean) =>
    act(create ? "create" : "switch", () => call((c) => c.ScmSwitchBranch({ projectId, branch, create })), () =>
      create ? `Created ${branch}` : `Switched to ${branch}`,
    ).then((done) => {
      setSwitching(null);
      if (done) {
        setBranchesOpen(false);
        setNewBranch("");
      }
    });
  const requestSwitch = (branch: string, create: boolean) => {
    if (ok !== null && ok.queuedMerges > 0 && ok.header.branch !== null && ok.header.branch !== branch) {
      setSwitching({ branch, create });
      return;
    }
    void doSwitch(branch, create);
  };

  const onMessageKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !readOnly && staged > 0 && message.trim() !== "") {
      e.preventDefault();
      void commit();
    }
  };


  const newestOpen = undo.find((u) => !u.undone) ?? null;
  const project = target.kind === "project";
  const shownView: View = view === "pr" && !project ? "changes" : view;

  /** ⌥⌘F / ⌥⌘↓ / ⌥⌘↑ while focus is inside the panel (the toolbar's tooltips name them). */
  const onPanelKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const action = scmKeyAction(e);
    if (action === null || ok === null || !project) return;
    e.preventDefault();
    if (action === "fetch" && busy === null) void fetchNow();
    if (action === "pull" && !readOnly) void pull();
    if (action === "push" && !readOnly && ok.header.branch !== null && ok.header.oid !== null) void push();
  };

  const selectRow = (row: (typeof groups)[number]["rows"][number]) => {
    if (row.group === "conflicts") {
      void openConflict(row.entry.path);
      return;
    }
    setConflictSides(null);
    // The owner's own pick wins over a reveal still waiting for its status read.
    setReveal(null);
    setSelected({ path: row.entry.path, side: row.side });
  };
  const detailOpen = (selected !== null && diff !== null) || conflictSides !== null;

  return (
    <div
      data-testid="scm-panel"
      data-project-id={projectId}
      data-state={status === null ? "loading" : status.state}
      data-busy={busy ?? undefined}
      onKeyDown={onPanelKey}
      className="@container flex h-full min-h-0 flex-col overflow-hidden bg-bg text-ui-base text-text"
    >
      {/* The panel's own heading: its sections' and cards' titles (h3) sit under it. */}
      <h2 className="sr-only">Source Control</h2>
      {/* Header */}
      {/* UI 11: one rhythm in the header: every block 12 px from the edges, 8 px apart, 12 px above the line. */}
      <div className="flex flex-col gap-2 border-b border-border pb-3">
        {targets.length > 0 ? (
          <div className="px-3 pt-3">
            <Select value={targetValue(target)} onValueChange={(v) => setTarget(targetOf(v))}>
              <SelectTrigger data-testid="scm-target" aria-label="Repository" size="sm" className="w-full max-w-sm text-ui-base">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="project">Project checkout</SelectItem>
                {targets.map((t) => (
                  <SelectItem key={t.cardId} value={`card:${t.cardId}`}>
                    Card: {t.title} ({t.column}){t.running ? " · running" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
        {ok !== null ? (
          <ScmToolbar
            header={ok.header}
            project={project}
            busy={busy}
            readOnly={readOnly}
            branchOpen={branchesOpen}
            undoLabel={newestOpen?.label ?? null}
            onBranch={() => void openBranches()}
            onFetch={() => void fetchNow()}
            onPull={() => void pull()}
            onPush={() => void push()}
            onUndo={() => newestOpen !== null && void undoEntry(newestOpen.id)}
          />
        ) : null}
        {ok !== null && project ? <ScmSyncLine projectId={projectId} git={boardGit} onUndone={() => void refresh()} /> : null}
        {branchesOpen && project && ok !== null ? <ScmBranchMenu branches={branches} busy={busy !== null} onSwitch={requestSwitch} /> : null}
        {ok !== null ? (
          <div className="px-3">
            <SegmentedControl aria-label="View" value={shownView} onValueChange={(v) => setView(v as View)} className="w-full">
              <SegmentedControlItem value="changes" data-testid="scm-tab-changes">
                Changes
                {ok.entries.length > 0 ? <span className="tabular-nums text-text-muted">{ok.entries.length}</span> : null}
              </SegmentedControlItem>
              <SegmentedControlItem value="history" data-testid="scm-tab-history">
                History
              </SegmentedControlItem>
              {project ? (
                <SegmentedControlItem value="pr" data-testid="scm-tab-pr">
                  Pull request
                </SegmentedControlItem>
              ) : null}
            </SegmentedControl>
          </div>
        ) : null}
        {notice !== null ? (
          <div
            data-testid="scm-notice"
            data-kind={notice.kind}
            role="status"
            className={`flex items-start gap-2 px-3 text-ui-sm ${notice.kind === "error" ? "text-status-danger" : "text-status-success"}`}
          >
            <Icon name={notice.kind === "error" ? "failed" : "check"} size="sm" className="mt-0.5" />
            <span className="min-w-0 whitespace-pre-wrap break-words">{notice.text}</span>
          </div>
        ) : null}
      </div>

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

      {shownView === "history" && ok !== null ? <ScmHistory projectId={projectId} target={target} nonce={historyNonce} /> : null}
      {shownView === "pr" && ok !== null ? (
        <div className="min-h-0 flex-1 overflow-auto p-3">
          <PrCard projectId={projectId} visible={visible} nonce={prNonce} readOnly={readOnly} />
        </div>
      ) : null}
      {ok !== null && shownView === "changes" ? (
        // Changes: the list and the diff side by side when the panel is wide, one scroll when narrow.
        <div className="min-h-0 flex-1 overflow-auto @2xl:flex @2xl:overflow-hidden">
          <div
            className={`flex flex-col gap-6 p-3 @2xl:min-h-0 @2xl:overflow-auto ${detailOpen ? "@2xl:w-96 @2xl:shrink-0 @2xl:border-r @2xl:border-border" : "@2xl:flex-1"}`}
          >
            {ok.writeBlock !== null ? (
              <div
                data-testid="scm-write-block"
                role="status"
                className="flex items-start gap-2 rounded-xl border border-status-warning-border bg-status-warning-bg px-3 py-2 text-ui-sm text-status-warning"
              >
                <Icon name="lock" size="sm" className="mt-0.5" />
                <span>{ok.writeBlock}</span>
              </div>
            ) : null}

            {/* Commit card */}
            <Card data-testid="scm-commit-card" className="gap-2 p-3">
              <Textarea
                data-testid="scm-message"
                aria-label="Commit message"
                placeholder={staged > 0 ? `Message for ${staged} staged file${staged === 1 ? "" : "s"}` : "Message"}
                value={message}
                disabled={ok.writeBlock !== null}
                onChange={(e) => setMessage(e.target.value)}
                onKeyDown={onMessageKey}
                rows={2}
                className="max-h-48 min-h-16 resize-none bg-bg text-ui-base"
              />
              <div className="flex items-center gap-2">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      data-testid="scm-draft"
                      disabled={ok.writeBlock !== null || staged === 0 || drafting || busy !== null}
                      onClick={() => void draft()}
                    >
                      {drafting ? <Spinner className="size-icon-sm" /> : <Icon name="ai" size="sm" />}
                      {drafting ? "Drafting…" : "Draft"}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{staged === 0 ? "Stage some changes first" : "Draft a message from the staged changes"}</TooltipContent>
                </Tooltip>
                {ok.hooks === "off" ? <span className="min-w-0 truncate text-ui-sm text-text-muted">Git hooks don't run in card worktrees.</span> : null}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      size="sm"
                      data-testid="scm-commit"
                      className="ml-auto"
                      disabled={readOnly || staged === 0 || message.trim() === ""}
                      onClick={() => void commit()}
                    >
                      {busy === "commit" ? <Spinner className="size-icon-sm" /> : <Icon name="commit" size="sm" />}
                      {busy === "commit" ? "Committing…" : staged > 0 ? `Commit ${staged}` : "Commit"}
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
            </Card>

            {conflicts !== null && conflicts.files.length > 0 ? (
              <div
                data-testid="scm-conflict-banner"
                role="alert"
                className="flex flex-col gap-2 rounded-xl border border-status-danger-border bg-status-danger-bg p-3"
              >
                <div className="flex items-center gap-2 text-ui-base font-medium text-status-danger">
                  <TintedIcon name="warning" hue="orange" size="sm" />
                  <span className="min-w-0 flex-1">
                    {conflicts.operation === null ? "Conflicts" : `${conflicts.operation[0]?.toUpperCase()}${conflicts.operation.slice(1)}`}
                    {conflicts.otherLabel !== null ? `: ${conflicts.otherLabel}` : ""} · {conflicts.files.length} conflicted file
                    {conflicts.files.length === 1 ? "" : "s"}
                  </span>
                </div>
                <ul className="flex flex-col">
                  {conflicts.files.map((f) => {
                    return (
                      <li key={f.path} className="flex items-center gap-2">
                        <ListItem
                          className="px-0 py-1.5"
                          icon={<FileIcon path={f.path} />}
                          title={<FilePath path={f.path} />}
                          trailing={
                            <Button
                              type="button"
                              size="xs"
                              variant="secondary"
                              data-testid="scm-conflict-resolve"
                              data-path={f.path}
                              disabled={busy !== null}
                              onClick={() => void openConflict(f.path)}
                            >
                              Resolve
                            </Button>
                          }
                        />
                      </li>
                    );
                  })}
                </ul>
                <Button type="button" size="xs" variant="ghost" data-testid="scm-ask-agent" className="self-start" disabled={busy !== null} onClick={askAgent}>
                  <Icon name="ai" size="sm" />
                  Ask an agent to resolve
                </Button>
              </div>
            ) : null}

            {ok.truncated ? <p className="text-ui-sm text-status-warning">Too many changes: only the first ones are listed.</p> : null}
            {groups.length === 0 ? (
              <EmptyState
                data-testid="scm-clean"
                illustration="noChanges"
                title="No changes"
                description={`The working tree matches ${ok.header.branch ?? "HEAD"}.`}
                className="py-6"
              />
            ) : null}
            {groups.map((g) => (
              <ScmGroupSection
                key={g.id}
                group={g}
                readOnly={readOnly}
                selected={selected}
                onSelect={selectRow}
                onStage={(paths) => void stage(paths)}
                onUnstage={(paths) => void unstage(paths)}
                onDiscard={(paths) => setDiscarding(paths)}
              />
            ))}

            {undo.length > 0 ? (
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
            ) : null}
          </div>

          {selected !== null && diff !== null ? (
            <div data-testid="scm-diff" data-path={diff.file.path} className="border-t border-border @2xl:min-h-0 @2xl:flex-1 @2xl:overflow-auto @2xl:border-t-0">
              <div className="sticky top-0 z-10 flex h-9 items-center gap-2 border-b border-border bg-bg px-3 text-ui-sm">
                <FileIcon path={diff.file.path} size="sm" />
                <span className="min-w-0 flex-1 truncate font-mono text-text" title={diff.file.path}>
                  {diff.file.path}
                </span>
                <span data-testid="scm-diff-side" className="flex shrink-0 items-center gap-1.5 text-text-muted">
                  <Icon name={selected.side === "staged" ? "check" : "fileEdit"} size="sm" className={selected.side === "staged" ? "text-hue-green" : "text-hue-amber"} />
                  {selected.side === "staged" ? "Staged" : "Working tree"}
                </span>
                <ChangeBadge change={changeOfDiffStatus(diff.file.status)} />
              </div>
              <ScmDiffView
                file={diff.file}
                side={selected.side}
                untracked={ok.entries.some((e) => e.path === selected.path && e.kind === "untracked")}
                readOnly={readOnly}
                onAction={onLinesAction}
              />
            </div>
          ) : null}
          {conflictSides !== null ? (
            <div className="border-t border-border @2xl:min-h-0 @2xl:flex-1 @2xl:overflow-auto @2xl:border-t-0">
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
          ) : null}
        </div>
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

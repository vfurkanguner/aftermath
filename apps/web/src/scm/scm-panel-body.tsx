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
import { call } from "@/data/connection";
import { PrCard } from "./pr-card";
import { ScmDiffView, type SelectionAction } from "./scm-diff-view";
import { ScmHistory } from "./scm-history";
import { conflictCardText, landDraft } from "./scm-part2-view";
import {
  agoText,
  discardConfirmText,
  errorText,
  groupsOf,
  headerText,
  pathsOf,
  pushLabel,
  rowKey,
  type ScmGroup,
  type ScmRow,
  stagedCount,
  switchConfirmText,
} from "./scm-view";

/*
 * Git panel §8: the Source Control panel. Header (target, branch, Fetch / Pull / Push), commit box,
 * the groups with per-row and per-group actions, the selected file's diff, and the Undo stack
 * ("Recent"). Re-reads on open, on window focus, every `SCM_POLL_MS` while visible and after every
 * action. Every write's refusal comes back as the server's own words.
 */

const BTN =
  "h-6 shrink-0 rounded border border-border px-2 text-[12px] text-text hover:bg-surface-2 disabled:cursor-default disabled:opacity-50";
const ROW_BTN = "h-5 rounded px-1.5 text-[11px] text-text-muted hover:bg-surface-2 hover:text-text";
const PROJECT: ScmTarget = { kind: "project" };

type Selected = { readonly path: string; readonly side: "staged" | "unstaged" };
type LinesRequest = { readonly action: SelectionAction; readonly selection: LineSelection; readonly what: string };

/** Part 2 §S8: the merge editor is its own chunk, loaded when a conflict is opened. */
const ConflictEditor = lazy(() => import("./conflict-editor"));
type Notice = { readonly kind: "ok" | "error"; readonly text: string };

const targetValue = (t: ScmTarget): string => (t.kind === "project" ? "project" : `card:${t.cardId}`);
const targetOf = (value: string): ScmTarget => (value.startsWith("card:") ? { kind: "card", cardId: value.slice(5) } : PROJECT);

export function ScmPanelBody({ projectId, visible }: { projectId: string; visible: boolean }) {
  const [target, setTarget] = useState<ScmTarget>(PROJECT);
  const [status, setStatus] = useState<ScmStatus | null>(null);
  const [targets, setTargets] = useState<ReadonlyArray<ScmCardTarget>>([]);
  const [undo, setUndo] = useState<ReadonlyArray<ScmUndoEntry>>([]);
  const [selected, setSelected] = useState<Selected | null>(null);
  const [diff, setDiff] = useState<ScmFileDiffResult | null>(null);
  const [view, setView] = useState<"changes" | "history">("changes");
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
  /** The box as it is now (a ✨ draft lands seconds later; text typed meanwhile must not be lost). */
  const messageRef = useRef(message);
  messageRef.current = message;

  /** A refresh asked for while one runs (a target switch, an action): one more pass after it. */
  const again = useRef(false);
  /** The refresh running now (with any pass asked for meanwhile): every caller waits for it all. */
  const running = useRef<Promise<void> | null>(null);
  const refreshOnce = useCallback(async (): Promise<void> => {
    const t = targetRef.current;
    const [s, list, u] = await Promise.all([
      call((c) => c.ScmGetStatus({ projectId, target: t })),
      call((c) => c.ScmTargets({ projectId })),
      call((c) => c.ScmUndoList({ projectId, target: t })),
    ]);
    if (targetRef.current !== t) {
      again.current = true;
      return;
    }
    if (s.ok) setStatus(s.value);
    else setNotice({ kind: "error", text: errorText(s.error) });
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
    setDiff(null);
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
      setDiff(null);
      return;
    }
    let alive = true;
    void call((c) => c.ScmFileDiff({ projectId, target, path: selected.path, side: selected.side })).then((r) => {
      if (!alive) return;
      if (r.ok) setDiff(r.value);
      else setDiff(null);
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
      }
    },
    [refresh],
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
  const fetchNow = () => act("fetch", () => call((c) => c.ScmFetch({ projectId, target })), (r) => r.message);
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

  const newestOpen = undo.find((u) => !u.undone)?.id ?? null;

  return (
    <div
      data-testid="scm-panel"
      data-project-id={projectId}
      data-state={status === null ? "loading" : status.state}
      data-busy={busy ?? undefined}
      className="flex h-full min-h-0 flex-col overflow-hidden bg-bg text-[13px] text-text"
    >
      {/* Header */}
      <div className="flex flex-col gap-2 border-b border-border px-3 py-2">
        <div className="flex items-center gap-2">
          <select
            data-testid="scm-target"
            aria-label="Repository"
            value={targetValue(target)}
            onChange={(e) => setTarget(targetOf(e.target.value))}
            className="h-6 min-w-0 max-w-[60%] truncate rounded border border-border bg-surface px-1 text-[12px]"
          >
            <option value="project">Project checkout</option>
            {targets.map((t) => (
              <option key={t.cardId} value={`card:${t.cardId}`}>
                Card: {t.title} ({t.column}){t.running ? " · running" : ""}
              </option>
            ))}
          </select>
          {ok !== null ? (
            <span data-testid="scm-header" className="min-w-0 truncate font-mono text-[12px] text-text-muted" title={headerText(ok.header)}>
              {headerText(ok.header)}
            </span>
          ) : null}
        </div>
        {ok !== null && target.kind === "project" ? (
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" data-testid="scm-branch-button" className={BTN} disabled={busy !== null} onClick={() => void openBranches()}>
              Branch: {ok.header.branch ?? "detached"}
            </button>
            <button type="button" data-testid="scm-fetch" className={BTN} disabled={busy !== null} onClick={() => void fetchNow()}>
              {busy === "fetch" ? "Fetching…" : "Fetch"}
            </button>
            <button type="button" data-testid="scm-pull" className={BTN} disabled={readOnly} onClick={() => void pull()}>
              {busy === "pull" ? "Pulling…" : ok.header.behind > 0 ? `Pull ↓${ok.header.behind}` : "Pull"}
            </button>
            <button
              type="button"
              data-testid="scm-push"
              className={BTN}
              disabled={readOnly || ok.header.branch === null || ok.header.oid === null}
              onClick={() => void push()}
            >
              {busy === "push" ? "Pushing…" : ok.header.ahead > 0 ? `${pushLabel(ok.header)} ↑${ok.header.ahead}` : pushLabel(ok.header)}
            </button>
          </div>
        ) : null}
        {ok !== null && target.kind === "project" ? <PrCard projectId={projectId} visible={visible} nonce={prNonce} readOnly={readOnly} /> : null}
        {ok !== null ? (
          <div role="tablist" className="flex gap-1 text-[12px]">
            {(["changes", "history"] as const).map((v) => (
              <button
                key={v}
                type="button"
                role="tab"
                data-testid={`scm-tab-${v}`}
                aria-selected={view === v}
                onClick={() => setView(v)}
                className={`h-6 rounded px-2 ${view === v ? "bg-surface-2 text-text" : "text-text-muted hover:text-text"}`}
              >
                {v === "changes" ? "Changes" : "History"}
              </button>
            ))}
          </div>
        ) : null}
        {branchesOpen && target.kind === "project" ? (
          <div data-testid="scm-branch-menu" className="flex max-h-48 flex-col gap-1 overflow-auto rounded border border-border bg-surface p-1">
            <div className="flex items-center gap-1">
              <input
                data-testid="scm-branch-new"
                aria-label="New branch name"
                placeholder="New branch name"
                value={newBranch}
                onChange={(e) => setNewBranch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && newBranch.trim() !== "") requestSwitch(newBranch.trim(), true);
                }}
                className="h-6 min-w-0 flex-1 rounded border border-border bg-bg px-1 text-[12px]"
              />
              <button
                type="button"
                data-testid="scm-branch-create"
                className={BTN}
                disabled={busy !== null || newBranch.trim() === ""}
                onClick={() => requestSwitch(newBranch.trim(), true)}
              >
                Create
              </button>
            </div>
            {branches.map((b) => (
              <button
                key={b.name}
                type="button"
                data-testid="scm-branch-item"
                data-branch={b.name}
                data-current={b.current || undefined}
                disabled={b.current || busy !== null}
                onClick={() => requestSwitch(b.name, false)}
                className="flex items-center justify-between rounded px-1.5 py-0.5 text-left text-[12px] hover:bg-surface-2 disabled:opacity-70"
              >
                <span className="truncate font-mono">
                  {b.current ? "● " : ""}
                  {b.name}
                </span>
                <span className="shrink-0 text-text-muted">{b.upstream ?? ""}</span>
              </button>
            ))}
          </div>
        ) : null}
        {notice !== null ? (
          <div
            data-testid="scm-notice"
            data-kind={notice.kind}
            role="status"
            className={`whitespace-pre-wrap break-words text-[12px] ${notice.kind === "error" ? "text-danger" : "text-text-muted"}`}
          >
            {notice.text}
          </div>
        ) : null}
      </div>

      {view === "history" && ok !== null ? <ScmHistory projectId={projectId} target={target} nonce={historyNonce} /> : null}
      <div className={`min-h-0 flex-1 overflow-auto ${view === "history" && ok !== null ? "hidden" : ""}`}>
        {status === null ? <div className="px-3 py-3 text-text-muted">Loading…</div> : null}
        {status !== null && status.state !== "ok" ? (
          <div data-testid="scm-unavailable" className="px-3 py-3 text-text-muted">
            {status.state === "missing"
              ? "The folder is gone."
              : status.state === "unsafe-repo"
                ? "This repository's .git is not in a shape the app trusts."
                : "Not a git repository."}
          </div>
        ) : null}
        {ok !== null ? (
          <>
            {ok.writeBlock !== null ? (
              <div data-testid="scm-write-block" role="status" className="border-b border-border px-3 py-2 text-[12px] text-warn">
                {ok.writeBlock}
              </div>
            ) : null}
            {/* Commit box */}
            <div className="flex flex-col gap-1.5 border-b border-border px-3 py-2">
              <textarea
                data-testid="scm-message"
                aria-label="Commit message"
                placeholder={staged > 0 ? `Message (⌘↩ to commit ${staged} file${staged === 1 ? "" : "s"})` : "Message"}
                value={message}
                disabled={ok.writeBlock !== null}
                onChange={(e) => setMessage(e.target.value)}
                onKeyDown={onMessageKey}
                rows={2}
                className="min-h-[44px] resize-y rounded border border-border bg-surface px-2 py-1 text-[12px] outline-none focus:border-text-muted"
              />
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="scm-draft"
                  className={BTN}
                  disabled={ok.writeBlock !== null || staged === 0 || drafting || busy !== null}
                  title={staged === 0 ? "Stage some changes first" : "Draft a message from the staged changes"}
                  onClick={() => void draft()}
                >
                  {drafting ? "Drafting…" : "✨ Draft"}
                </button>
                <button
                  type="button"
                  data-testid="scm-commit"
                  className={BTN}
                  disabled={readOnly || staged === 0 || message.trim() === ""}
                  title={staged === 0 ? "Stage some changes first" : undefined}
                  onClick={() => void commit()}
                >
                  {busy === "commit" ? "Committing…" : staged > 0 ? `Commit ${staged}` : "Commit"}
                </button>
                <span className="text-[11px] text-text-muted">
                  {ok.hooks === "off" ? "Git hooks don't run in card worktrees." : null}
                </span>
              </div>
            </div>
            {conflicts !== null && conflicts.files.length > 0 ? (
              <div data-testid="scm-conflict-banner" className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-[12px]">
                <span className="min-w-0 flex-1 truncate text-warn">
                  {conflicts.operation === null ? "Conflicts" : `${conflicts.operation[0]?.toUpperCase()}${conflicts.operation.slice(1)}`}
                  {conflicts.otherLabel !== null ? `: ${conflicts.otherLabel}` : ""} · {conflicts.files.length} conflicted file
                  {conflicts.files.length === 1 ? "" : "s"}
                </span>
                <button type="button" data-testid="scm-ask-agent" className={BTN} disabled={busy !== null} onClick={askAgent}>
                  Ask an agent to resolve
                </button>
              </div>
            ) : null}
            {ok.truncated ? <div className="px-3 py-1 text-[11px] text-warn">Too many changes: only the first ones are listed.</div> : null}
            {groups.length === 0 ? (
              <div data-testid="scm-clean" className="px-3 py-3 text-text-muted">
                No changes.
              </div>
            ) : null}
            {groups.map((g) => (
              <GroupView
                key={g.id}
                group={g}
                readOnly={readOnly}
                selected={selected}
                onSelect={(row) => {
                  if (row.group === "conflicts") {
                    void openConflict(row.entry.path);
                    return;
                  }
                  setConflictSides(null);
                  setSelected({ path: row.entry.path, side: row.side });
                }}
                onStage={(paths) => void stage(paths)}
                onUnstage={(paths) => void unstage(paths)}
                onDiscard={(paths) => setDiscarding(paths)}
              />
            ))}
            {selected !== null && diff !== null ? (
              <div data-testid="scm-diff" data-path={diff.file.path} className="border-t border-border">
                <div className="sticky top-0 z-10 bg-bg px-3 py-1 font-mono text-[12px] text-text-muted">
                  {diff.file.path} · {selected.side}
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
              <Suspense fallback={<div className="px-3 py-2 text-text-muted">Loading the merge editor…</div>}>
                <ConflictEditor
                  sides={conflictSides}
                  operation={conflicts?.operation ?? null}
                  readOnly={readOnly}
                  onResolve={(r) => void resolve(conflictSides.path, r)}
                  onClose={() => setConflictSides(null)}
                />
              </Suspense>
            ) : null}
          </>
        ) : null}
      </div>

      {/* Undo stack */}
      {undo.length > 0 ? (
        <details data-testid="scm-recent" className="border-t border-border px-3 py-1.5" open>
          <summary className="cursor-pointer text-[12px] text-text-muted">Recent</summary>
          <ul className="mt-1 flex max-h-40 flex-col gap-0.5 overflow-auto">
            {undo.map((u) => (
              <li key={u.id} data-testid="scm-undo-item" data-kind={u.kind} data-undone={u.undone || undefined} className="flex items-center gap-2 text-[12px]">
                <span className={`min-w-0 flex-1 truncate ${u.undone ? "text-text-muted line-through" : ""}`}>{u.label}</span>
                <span className="shrink-0 text-[11px] text-text-muted">{agoText(u.at, now)}</span>
                {u.id === newestOpen ? (
                  <button type="button" data-testid="scm-undo" className={BTN} disabled={readOnly} onClick={() => void undoEntry(u.id)}>
                    Undo
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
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

function GroupView({
  group,
  readOnly,
  selected,
  onSelect,
  onStage,
  onUnstage,
  onDiscard,
}: {
  group: ScmGroup;
  readOnly: boolean;
  selected: Selected | null;
  onSelect: (row: ScmRow) => void;
  onStage: (paths: ReadonlyArray<string>) => void;
  onUnstage: (paths: ReadonlyArray<string>) => void;
  onDiscard: (paths: ReadonlyArray<string>) => void;
}) {
  const all = group.rows.flatMap(pathsOf);
  const canStage = group.id === "changes" || group.id === "untracked" || group.id === "conflicts";
  const canDiscard = group.id === "changes" || group.id === "untracked";
  return (
    <section data-testid={`scm-group-${group.id}`} className="py-1">
      <div className="flex items-center gap-2 px-3 py-1">
        <span className="text-[11px] font-medium uppercase tracking-wide text-text-muted">
          {group.title} <span className="tabular-nums">{group.rows.length}</span>
        </span>
        <span className="ml-auto flex gap-1">
          {group.id === "staged" ? (
            <button type="button" data-testid="scm-group-unstage" className={ROW_BTN} disabled={readOnly} onClick={() => onUnstage(all)}>
              Unstage all
            </button>
          ) : null}
          {canStage ? (
            <button type="button" data-testid="scm-group-stage" className={ROW_BTN} disabled={readOnly} onClick={() => onStage(all)}>
              Stage all
            </button>
          ) : null}
          {canDiscard ? (
            <button type="button" data-testid="scm-group-discard" className={ROW_BTN} disabled={readOnly} onClick={() => onDiscard(all)}>
              Discard all
            </button>
          ) : null}
        </span>
      </div>
      <ul>
        {group.rows.map((row) => {
          const isSelected = selected?.path === row.entry.path && selected.side === row.side;
          return (
            <li
              key={rowKey(row)}
              data-testid="scm-row"
              data-path={row.entry.path}
              data-group={group.id}
              aria-selected={isSelected}
              className={`group flex items-center gap-2 px-3 py-0.5 hover:bg-surface-2 ${isSelected ? "bg-surface-2" : ""}`}
            >
              <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={() => onSelect(row)}>
                <span className="w-3 shrink-0 text-center font-mono text-[11px] text-text-muted">{row.letter}</span>
                <span className="min-w-0 truncate font-mono text-[12px]" title={row.entry.path}>
                  {row.entry.origPath !== undefined && row.group === "staged" ? `${row.entry.origPath} → ${row.entry.path}` : row.entry.path}
                </span>
              </button>
              <span className="flex shrink-0 gap-0.5 opacity-60 group-hover:opacity-100">
                {group.id === "staged" ? (
                  <button type="button" data-testid="scm-row-unstage" className={ROW_BTN} disabled={readOnly} onClick={() => onUnstage(pathsOf(row))}>
                    Unstage
                  </button>
                ) : null}
                {canStage ? (
                  <button type="button" data-testid="scm-row-stage" className={ROW_BTN} disabled={readOnly} onClick={() => onStage(pathsOf(row))}>
                    Stage
                  </button>
                ) : null}
                {canDiscard ? (
                  <button type="button" data-testid="scm-row-discard" className={ROW_BTN} disabled={readOnly} onClick={() => onDiscard(pathsOf(row))}>
                    Discard
                  </button>
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

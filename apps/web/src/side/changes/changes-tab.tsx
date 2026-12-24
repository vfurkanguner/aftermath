import {
  type DiffBaseChoice,
  type DiffFile,
  type EditorTargetInfo,
  editorTargetKey,
  SCM_POLL_MS,
  type ScmStatus,
  type ScmTarget,
} from "@aftermath/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { DiffCounts } from "@/chat/chat-header";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon, type IconName } from "@/components/ui/icon";
import { ListItem } from "@/components/ui/list-item";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { Toolbar, ToolbarButton, ToolbarGroup } from "@/components/ui/toolbar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { call } from "@/data/connection";
import { type DiffError, useDiff } from "@/data/diff";
import { refreshProjectGit } from "@/data/project-git";
import { useThreadMeta } from "@/data/store";
import { openScm } from "@/dock/dock-store";
import type { ActiveChat } from "@/dock/dock-store";
import { type DiffStyle, FileDiffBody } from "@/review/file-diff";
import { ChangeBadge, DirHeader, FileIcon, FilePath } from "@/scm/git-file";
import { CHANGE_LOOK, changeOfDiffStatus, dirGroupsOf } from "@/scm/git-status";
import { requestScmReveal } from "@/scm/scm-reveal";
import { errorText, splitPath } from "@/scm/scm-view";
import { openInEditorLater } from "../editor/open-later";
import { onTabClosed, type SideTab } from "../side-tabs-store";
import { baseText, DISCARD_CONFIRM_TEXT, emptyText, firstChangedLine, inStatus, writesOf } from "./changes-view";

/*
 * The side panel's Changes tab (owner request 2026-12-10, "git diff on the right side, when
 * needed"): the current chat's checkout (the project root, or its card or chat worktree) against a
 * base the owner picks: Uncommitted (HEAD) or Branch (everything since the worktree's branch point).
 * A file list with status letters and +/− counts; the selected file's diff below it, split or
 * unified (remembered). Live: the shared diff refresh (a turn's end, focus) plus a re-read every few
 * seconds while the chat's agent is running (not while it waits on an approval) and the window shows. Stage and Discard follow the Source Control panel's rules and
 * are offered in the project checkout only; a card's worktree is view-only (and says so while its
 * agent runs).
 */

const DIFF_STYLE_KEY = "aftermath.changes.diffStyle";
/** While the chat's agent runs, its checkout's diff is re-read this often (coalesced with the rest; a hidden window skips it). */
export const CHANGES_LIVE_MS = 3_000;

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

/** Per tab, what the owner picked: kept while the tab is hidden (only the active tab is mounted). */
interface TabMemory {
  base: DiffBaseChoice | null;
  selected: string | null;
}
const memory = new Map<string, TabMemory>();
const memoryOf = (tabId: string): TabMemory => {
  let m = memory.get(tabId);
  if (m === undefined) {
    m = { base: null, selected: null };
    memory.set(tabId, m);
  }
  return m;
};
// A closed tab's memory goes with it (this module loads with the first Changes tab, before any closes).
onTabClosed((tab) => {
  if (tab.kind === "changes") memory.delete(tab.id);
});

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

function Tip({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function FileAction({
  label,
  icon,
  testId,
  disabled = false,
  onClick,
}: {
  label: string;
  icon: IconName;
  testId: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Tip label={label}>
      <Button type="button" variant="ghost" size="icon-xs" aria-label={label} data-testid={testId} disabled={disabled} onClick={onClick}>
        <Icon name={icon} size="sm" />
      </Button>
    </Tip>
  );
}

/** UI 11: a file of the list, as Source Control draws one (its type's icon, its change's tinted badge). */
function FileRow({ file, nested, selected, onSelect }: { file: DiffFile; nested: boolean; selected: boolean; onSelect: () => void }) {
  const change = changeOfDiffStatus(file.status);
  const renamed = file.oldPath !== undefined && file.oldPath !== file.path;
  return (
    <li data-testid="changes-row" data-path={file.path} data-status={CHANGE_LOOK[change].letter} data-selected={selected || undefined} className="flex">
      <ListItem
        asChild
        selected={selected}
        icon={<FileIcon path={file.path} />}
        title={<FilePath path={file.path} {...(renamed ? { from: file.oldPath } : {})} showDir={false} />}
        trailing={
          <span className="flex items-center gap-2 text-ui-sm">
            {file.additions !== null && file.deletions !== null ? (
              <span data-testid="changes-row-counts">
                {/* On the selected row's tinted background the green and red fall under 4.5:1 in
                    some themes (the UI audit): the counts take the row's muted text there. */}
                <DiffCounts additions={file.additions} deletions={file.deletions} muted={selected} />
              </span>
            ) : null}
            <ChangeBadge change={change} />
          </span>
        }
        className={nested ? "w-full py-1.5 pl-6" : "w-full py-1.5"}
      >
        <button type="button" aria-current={selected || undefined} onClick={onSelect} />
      </ListItem>
    </li>
  );
}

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
  const [statusNonce, setStatusNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState<string | null>(null);
  const setBase = (b: DiffBaseChoice) => {
    mem.base = b;
    setBaseState(b);
  };
  const setSelected = useCallback(
    (p: string | null) => {
      mem.selected = p;
      setSelectedState(p);
    },
    [mem],
  );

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
  // UI 11: the list reads by folder (root files first), so "the first one" is the first shown.
  const dirs = useMemo(() => dirGroupsOf(files, (f) => splitPath(f.path).dir), [files]);
  const shown = useMemo(() => dirs.flatMap((d) => d.items), [dirs]);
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

  const scmOk = scmStatus?.state === "ok" ? scmStatus : null;
  const writeBlock =
    scmOk !== null ? scmOk.writeBlock : checkout?.info?.running === true ? "An agent is running on this card — stop it to edit" : null;
  // Stage and Discard: the project checkout only, while Source Control would allow them.
  const writable = checkout?.scm?.kind === "project" && scmOk !== null && scmOk.writeBlock === null && !busy;
  const writes = selected !== null && scmOk !== null ? writesOf(scmOk.entries, selected.path) : null;

  const act = async (what: "stage" | "discard", path: string) => {
    const target = checkout?.scm;
    if (target === undefined || target === null) return;
    setBusy(true);
    setNotice(null);
    const r =
      what === "stage"
        ? await call((c) => c.ScmStage({ projectId, target, paths: [path] }))
        : await call((c) => c.ScmDiscard({ projectId, target, paths: [path] }));
    setBusy(false);
    if (!r.ok) setNotice(errorText(r.error));
    setStatusNonce((n) => n + 1);
    refresh();
    void refreshProjectGit(projectId);
  };

  const openEditor = (f: DiffFile) =>
    openInEditorLater({ threadId, path: f.path, line: firstChangedLine(f.patch) });
  const openSourceControl = (f: DiffFile) => {
    const target = checkout?.scm;
    if (target === undefined || target === null) return;
    requestScmReveal(projectId, { target, path: f.path });
    openScm(projectId);
  };

  const state = result === null ? (error !== null ? "failed" : "loading") : result.state;
  const baseKnown = ok?.base.kind ?? null;

  return (
    <div
      data-testid="changes-tab"
      data-state={state}
      data-base={base}
      data-loading={loading ? "true" : "false"}
      data-chat={chat.key}
      className="flex h-full min-h-0 flex-col @container"
    >
      <Toolbar aria-label="Changes" className="border-b border-border px-3">
        <ToolbarGroup>
          <SegmentedControl
            aria-label="Compare with"
            data-testid="changes-base"
            value={base}
            onValueChange={(v) => setBase(v === "default" ? "default" : "head")}
            className="h-7 [&>button]:h-6 [&>button]:px-2 [&>button]:text-ui-sm"
          >
            <SegmentedControlItem value="head" data-testid="changes-base-head" title="Only what is not committed yet">
              Uncommitted
            </SegmentedControlItem>
            <SegmentedControlItem
              value="default"
              data-testid="changes-base-branch"
              disabled={!worktree}
              title={worktree ? "Everything since this worktree's branch was cut" : "Only a worktree has a branch point"}
            >
              Branch
            </SegmentedControlItem>
          </SegmentedControl>
        </ToolbarGroup>
        <ToolbarGroup align="end">
          <Tip label={diffStyle === "split" ? "Show unified" : "Show side by side"}>
            <ToolbarButton
              aria-label="Side by side"
              aria-pressed={diffStyle === "split"}
              data-testid="changes-style"
              data-style={diffStyle}
              onClick={() => pickStyle(diffStyle === "split" ? "unified" : "split")}
            >
              <Icon name="splitRight" />
            </ToolbarButton>
          </Tip>
          <Tip label="Refresh">
            <ToolbarButton aria-label="Refresh changes" data-testid="changes-refresh" onClick={refresh}>
              <Icon name="refresh" className={loading ? "animate-spin" : undefined} />
            </ToolbarButton>
          </Tip>
        </ToolbarGroup>
      </Toolbar>
      {ok !== null ? (
        <div data-testid="changes-summary" className="flex h-7 shrink-0 items-center gap-2 border-b border-border px-4 text-ui-sm text-text-muted">
          <Icon name="diff" size="sm" className="text-hue-blue" />
          <span className="min-w-0 truncate" data-testid="changes-base-text" data-kind={baseKnown ?? undefined}>
            {`${ok.totals.files} ${ok.totals.files === 1 ? "file" : "files"} ${baseText(ok.base)}`}
          </span>
          <span className="ml-auto">
            <DiffCounts additions={ok.totals.additions} deletions={ok.totals.deletions} approximate={ok.totals.approximate} muted={ok.totals.files === 0} />
          </span>
        </div>
      ) : null}
      {/* Why Stage and Discard are off: a card's running agent, or a merge or rebase in progress. */}
      {writeBlock !== null && checkout?.scm != null ? (
        <div data-testid="changes-readonly" role="status" className="flex min-h-8 shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 text-ui-sm text-text-muted">
          <Icon name="lock" size="sm" className="text-hue-amber" />
          {writeBlock}
        </div>
      ) : null}
      {notice !== null ? (
        <div data-testid="changes-notice" role="alert" className="flex min-h-8 shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 text-ui-sm text-danger-text">
          <Icon name="failed" size="sm" />
          {notice}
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
          <ul data-testid="changes-files" aria-label="Changed files" className="flex max-h-[40%] shrink-0 flex-col overflow-y-auto border-b border-border px-1.5 pt-0 pb-2">
            {dirs.flatMap((d) =>
              d.dir === ""
                ? d.items.map((f) => <FileRow key={f.path} file={f} nested={false} selected={f.path === selected?.path} onSelect={() => setSelected(f.path)} />)
                : [
                    <li key={`dir:${d.dir}`} className="flex flex-col">
                      <ul className="flex flex-col">
                        <DirHeader dir={d.dir} count={d.items.length} />
                        {d.items.map((f) => (
                          <FileRow key={f.path} file={f} nested selected={f.path === selected?.path} onSelect={() => setSelected(f.path)} />
                        ))}
                      </ul>
                    </li>,
                  ],
            )}
          </ul>
          {selected !== null ? (
            <section data-testid="changes-file" data-path={selected.path} aria-label={`Diff of ${selected.path}`} className="flex min-h-0 flex-1 flex-col">
              <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border pr-3 pl-4">
                <FileIcon path={selected.path} size="sm" />
                <span className="min-w-0 flex-1 truncate font-mono text-ui-sm text-text" title={selected.path}>
                  {selected.path}
                </span>
                <ChangeBadge change={changeOfDiffStatus(selected.status)} />
                <FileAction
                  label="Open in Editor"
                  icon="code"
                  testId="changes-open-editor"
                  disabled={selected.status === "deleted"}
                  onClick={() => openEditor(selected)}
                />
                {/* Source Control lists uncommitted changes only: a file only on the Branch has no row
                    there. Until the status is read (or while it fails) the action stays; the panel
                    says so if the file has no row. */}
                {checkout?.scm != null && (scmOk === null || inStatus(scmOk.entries, selected.path)) ? (
                  <FileAction label="Open in Source Control" icon="sourceControl" testId="changes-open-scm" onClick={() => openSourceControl(selected)} />
                ) : null}
                {checkout?.scm?.kind === "project" && writes !== null && writes.stage ? (
                  <FileAction label="Stage" icon="add" testId="changes-stage" disabled={!writable} onClick={() => void act("stage", selected.path)} />
                ) : null}
                {checkout?.scm?.kind === "project" && writes !== null && writes.discard ? (
                  <FileAction
                    label="Discard changes"
                    icon="discard"
                    testId="changes-discard"
                    disabled={!writable}
                    onClick={() => setConfirmDiscard(selected.path)}
                  />
                ) : null}
              </div>
              {/* The diff's code box takes focus inside its shadow root; the host (what the page sees
                  as focused) draws the ring, so keyboard focus is always visible. */}
              <div className="min-h-0 flex-1 overflow-auto [&_diffs-container:focus-within]:outline-2 [&_diffs-container:focus-within]:-outline-offset-2 [&_diffs-container:focus-within]:outline-text">
                <FileDiffBody file={selected} diffStyle={diffStyle} />
              </div>
            </section>
          ) : null}
        </>
      )}
      <ConfirmDialog
        open={confirmDiscard !== null}
        title="Discard changes?"
        description={DISCARD_CONFIRM_TEXT}
        confirmLabel="Discard"
        danger
        testId="changes-discard-confirm"
        onCancel={() => setConfirmDiscard(null)}
        onConfirm={() => {
          const p = confirmDiscard;
          setConfirmDiscard(null);
          if (p !== null) void act("discard", p);
        }}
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
  return (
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
  );
}

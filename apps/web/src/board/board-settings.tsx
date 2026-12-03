import {
  AGENT_RUN_DEPTH_COPY,
  AGENT_RUN_DEPTH_MAX,
  AGENT_RUN_DEPTH_MIN,
  type AllowedFolder,
  type BoardSettings as BoardSettingsData,
  LET_AGENTS_MANAGE_CARDS_COPY,
  MAX_RUNNING_MAX,
  MAX_RUNNING_MIN,
  type OrphanWorktree,
  TEST_TIMEOUT_MIN_MAX,
  TEST_TIMEOUT_MIN_MIN,
  type TestSettings,
} from "@aftermath/contracts";
import { Minus, Plus } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { actionErrorCopy, setMaxRunning } from "@/data/board";
import { call } from "@/data/connection";
import { ConfirmDialog } from "./confirm-dialog";

const STEP_CLASS =
  "flex size-6 items-center justify-center rounded text-text-muted hover:bg-surface-2 hover:text-text disabled:pointer-events-none disabled:opacity-40";

/**
 * The max running stepper (`board-settings`): agents allowed at once across every project.
 * Lowering it never stops anything; it only holds later starts in the queue.
 */
export function BoardSettings({ projectId, maxRunning }: { projectId: string; maxRunning: number }) {
  const [busy, setBusy] = useState(false);
  const change = (next: number): void => {
    if (busy || next < MAX_RUNNING_MIN || next > MAX_RUNNING_MAX) return;
    setBusy(true);
    void setMaxRunning(projectId, next).finally(() => setBusy(false));
  };
  return (
    <>
    <div
      data-testid="board-settings"
      role="group"
      aria-label="Agents running at once"
      title="Agents running at once, across every project"
      className="flex items-center gap-1 px-1"
    >
      <span className="pl-1 text-[12px] text-text-muted">Max</span>
      <button
        type="button"
        data-testid="board-settings-dec"
        aria-label="Fewer agents at once"
        disabled={busy || maxRunning <= MAX_RUNNING_MIN}
        onClick={() => change(maxRunning - 1)}
        className={STEP_CLASS}
      >
        <Minus className="size-3.5" aria-hidden="true" />
      </button>
      <span
        data-testid="board-settings-value"
        aria-live="polite"
        className="min-w-4 text-center text-[12px] text-text tabular-nums"
      >
        {maxRunning}
      </span>
      <button
        type="button"
        data-testid="board-settings-inc"
        aria-label="More agents at once"
        disabled={busy || maxRunning >= MAX_RUNNING_MAX}
        onClick={() => change(maxRunning + 1)}
        className={STEP_CLASS}
      >
        <Plus className="size-3.5" aria-hidden="true" />
      </button>
    </div>
    <TestSettingsButton projectId={projectId} />
    <AgentSettingsButton />
    <AllowedFoldersButton projectId={projectId} />
    </>
  );
}

const TEST_COPY = {
  open: "Tests",
  title: "Test (e2e) settings",
  intro:
    "A card moved into Test (e2e) has its agent write tests, then Aftermath runs the project's e2e suite and decides.",
  e2eCommand: "E2E command",
  e2eCommandHint: "Commands that daemonize (start a background service and exit) are not stopped after the run.",
  projectFolder: "E2E project folder",
  projectFolderHint: "Relative to the card's worktree, for a monorepo package. Empty: the worktree root.",
  projectFolderPlaceholder: "apps/web",
  appStartCommand: "App start command",
  appStartHint: "Only when the e2e config does not start the app itself.",
  appUrl: "App URL",
  appUrlPlaceholder: "http://127.0.0.1:3000",
  appBoth: "Set both the App start command and the App URL, or neither.",
  timeout: "Test run timeout (min)",
  timeoutHint: "Across every project.",
  timeoutRange: `The timeout must be ${TEST_TIMEOUT_MIN_MIN} to ${TEST_TIMEOUT_MIN_MAX} minutes.`,
  found: "Found",
  missing: "No e2e config found. Set up e2e for this project, or set an E2E command.",
  loadFailed: "Could not load the test settings.",
  save: "Save",
  cancel: "Cancel",
} as const;

const FIELD_CLASS = "h-8 font-mono text-[12px] md:text-[12px]";

type TestForm = { e2eCommand: string; projectFolder: string; appStartCommand: string; appUrl: string; timeoutMin: string };

/** "Tests": the project's test settings (E2E command, App start command, App URL, Test run timeout). */
function TestSettingsButton({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState<TestSettings | null>(null);
  const [form, setForm] = useState<TestForm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    let live = true;
    void call((c) => c.GetTestSettings({ projectId })).then((r) => {
      if (!live) return;
      if (!r.ok) {
        setError(TEST_COPY.loadFailed);
        return;
      }
      setError(null);
      setSettings(r.value);
      setForm({
        e2eCommand: r.value.e2eCommand,
        projectFolder: r.value.projectFolder,
        appStartCommand: r.value.appStartCommand,
        appUrl: r.value.appUrl,
        timeoutMin: String(r.value.timeoutMin),
      });
    });
    return () => {
      live = false;
    };
  }, [open, projectId]);

  const save = async (): Promise<void> => {
    if (form === null) return;
    const timeoutMin = Number.parseInt(form.timeoutMin, 10);
    if (!Number.isInteger(timeoutMin) || timeoutMin < TEST_TIMEOUT_MIN_MIN || timeoutMin > TEST_TIMEOUT_MIN_MAX) {
      setError(TEST_COPY.timeoutRange);
      return;
    }
    if ((form.appStartCommand.trim() === "") !== (form.appUrl.trim() === "")) {
      setError(TEST_COPY.appBoth);
      return;
    }
    setBusy(true);
    const r = await call((c) =>
      c.SetTestSettings({
        projectId,
        e2eCommand: form.e2eCommand,
        projectFolder: form.projectFolder,
        appStartCommand: form.appStartCommand,
        appUrl: form.appUrl,
        timeoutMin,
      }),
    );
    setBusy(false);
    if (!r.ok) {
      setError(actionErrorCopy(r.error));
      return;
    }
    setSettings(r.value);
    setOpen(false);
  };

  const field = (key: keyof TestForm, label: string, testId: string, hint?: string, placeholder?: string) => (
    <label className="flex flex-col gap-1">
      <span className="text-[12px] text-text">{label}</span>
      <Input
        data-testid={testId}
        className={FIELD_CLASS}
        value={form?.[key] ?? ""}
        placeholder={placeholder}
        inputMode={key === "timeoutMin" ? "numeric" : undefined}
        disabled={form === null || busy}
        onChange={(e) => setForm((f) => (f === null ? f : { ...f, [key]: e.target.value }))}
      />
      {hint === undefined ? null : <span className="text-[11px] text-text-muted">{hint}</span>}
    </label>
  );

  return (
    <>
      <button
        type="button"
        data-testid="board-test-settings-open"
        onClick={() => setOpen(true)}
        className="h-6 rounded px-1 text-[12px] text-text-muted hover:text-text focus-visible:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        {TEST_COPY.open}
      </button>
      <Dialog open={open} onOpenChange={(next) => (next ? undefined : setOpen(false))}>
        <DialogContent data-testid="board-test-settings" className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{TEST_COPY.title}</DialogTitle>
            <DialogDescription>{TEST_COPY.intro}</DialogDescription>
          </DialogHeader>
          {settings === null ? null : (
            <p data-testid="test-settings-detected" className="text-[12px] text-text-muted">
              {settings.detected === null ? TEST_COPY.missing : `${TEST_COPY.found} ${settings.detected}`}
            </p>
          )}
          <div className="flex flex-col gap-3">
            {field("e2eCommand", TEST_COPY.e2eCommand, "test-settings-e2e-command", TEST_COPY.e2eCommandHint, settings?.defaultCommand)}
            {field("projectFolder", TEST_COPY.projectFolder, "test-settings-project-folder", TEST_COPY.projectFolderHint, TEST_COPY.projectFolderPlaceholder)}
            {field("appStartCommand", TEST_COPY.appStartCommand, "test-settings-app-command", TEST_COPY.appStartHint)}
            {field("appUrl", TEST_COPY.appUrl, "test-settings-app-url", undefined, TEST_COPY.appUrlPlaceholder)}
            {field("timeoutMin", TEST_COPY.timeout, "test-settings-timeout", TEST_COPY.timeoutHint)}
          </div>
          {error === null ? null : (
            <p role="alert" className="text-[12px] text-danger">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
              {TEST_COPY.cancel}
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="test-settings-save"
              disabled={form === null || busy}
              onClick={() => void save()}
            >
              {TEST_COPY.save}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

const AGENT_COPY = {
  open: "Agents",
  title: "Agents on the board",
  intro:
    "Card runs and chats get board tools: an agent can make cards and move or edit its own card and the cards it made. Its moves into In progress or Test (e2e) start runs after the usual undo window.",
  manageHint: "Off: no agent gets the board tools.",
  depthHint: "Runs started by agents, one after another, before the owner must continue.",
  loadFailed: "Could not load the agent settings.",
  fewer: "Shallower chains",
  more: "Deeper chains",
} as const;

/** "Agents": "Let agents manage cards" and "Agent-started run depth" (across every project; saved at once). */
function AgentSettingsButton() {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState<BoardSettingsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    let live = true;
    void call((c) => c.GetBoardSettings({})).then((r) => {
      if (!live) return;
      if (!r.ok) {
        setError(AGENT_COPY.loadFailed);
        return;
      }
      setError(null);
      setSettings(r.value);
    });
    return () => {
      live = false;
    };
  }, [open]);

  const save = async (patch: { agentsManageCards?: boolean; agentRunDepth?: number }): Promise<void> => {
    setBusy(true);
    const r = await call((c) => c.SetBoardSettings(patch));
    setBusy(false);
    if (!r.ok) {
      setError(actionErrorCopy(r.error));
      return;
    }
    setError(null);
    setSettings(r.value);
  };
  const depth = settings?.agentRunDepth ?? null;

  return (
    <>
      <button
        type="button"
        data-testid="board-agent-settings-open"
        onClick={() => setOpen(true)}
        className="h-6 rounded px-1 text-[12px] text-text-muted hover:text-text focus-visible:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        {AGENT_COPY.open}
      </button>
      <Dialog open={open} onOpenChange={(next) => (next ? undefined : setOpen(false))}>
        <DialogContent data-testid="board-agent-settings" className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{AGENT_COPY.title}</DialogTitle>
            <DialogDescription>{AGENT_COPY.intro}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                data-testid="agent-settings-manage"
                className="mt-0.5 size-4 accent-primary"
                checked={settings?.agentsManageCards ?? false}
                disabled={settings === null || busy}
                onChange={(e) => void save({ agentsManageCards: e.target.checked })}
              />
              <span className="flex flex-col gap-0.5">
                <span className="text-[12px] text-text">{LET_AGENTS_MANAGE_CARDS_COPY}</span>
                <span className="text-[11px] text-text-muted">{AGENT_COPY.manageHint}</span>
              </span>
            </label>
            <div className="flex flex-col gap-1">
              <div role="group" aria-label={AGENT_RUN_DEPTH_COPY} className="flex items-center gap-1">
                <span className="flex-1 text-[12px] text-text">{AGENT_RUN_DEPTH_COPY}</span>
                <button
                  type="button"
                  data-testid="agent-settings-depth-dec"
                  aria-label={AGENT_COPY.fewer}
                  disabled={depth === null || busy || depth <= AGENT_RUN_DEPTH_MIN}
                  onClick={() => depth !== null && void save({ agentRunDepth: depth - 1 })}
                  className={STEP_CLASS}
                >
                  <Minus className="size-3.5" aria-hidden="true" />
                </button>
                <span
                  data-testid="agent-settings-depth"
                  aria-live="polite"
                  className="min-w-4 text-center text-[12px] text-text tabular-nums"
                >
                  {depth ?? ""}
                </span>
                <button
                  type="button"
                  data-testid="agent-settings-depth-inc"
                  aria-label={AGENT_COPY.more}
                  disabled={depth === null || busy || depth >= AGENT_RUN_DEPTH_MAX}
                  onClick={() => depth !== null && void save({ agentRunDepth: depth + 1 })}
                  className={STEP_CLASS}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                </button>
              </div>
              <span className="text-[11px] text-text-muted">{AGENT_COPY.depthHint}</span>
            </div>
          </div>
          {error === null ? null : (
            <p role="alert" className="text-[12px] text-danger">
              {error}
            </p>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

const ORPHAN_COPY = {
  open: "Orphaned worktrees",
  title: "Orphaned worktrees",
  intro:
    "Worktrees of deleted cards. Their folders and branches stay until you remove them here; the branch and its commits are kept unless you ask.",
  empty: "No orphaned worktrees.",
  loadFailed: "Could not load the worktrees.",
  removeTitle: "Remove the worktree folder?",
  removeDirty: "The worktree has uncommitted or untracked changes. Removing it deletes them.",
  deleteBranch: "Also delete the branch (only if merged)",
  removed: "Worktree removed.",
  branchDeleted: "Worktree and branch removed.",
  branchKeptUnmerged: "Worktree removed. Branch kept: it has unmerged commits.",
  branchKeptCheckedOut: "Worktree removed. Branch kept: it is checked out elsewhere.",
  locked: "The worktree is locked, so it was not removed.",
  stopped: "The removal did not finish. The worktree may be half-deleted: remove it again.",
  alreadyRemoving: "This worktree is already being removed. Wait for it to finish.",
} as const;

const ORPHAN_STATE_LABEL: Readonly<Record<OrphanWorktree["state"], string>> = {
  active: "On disk",
  missing: "Folder missing",
  "removal-failed": "Removal did not finish",
  removing: "Removing…",
};

const basename = (path: string): string => path.split(/[\\/]/).filter((p) => p !== "").pop() ?? path;

type RemoveStep = { readonly id: string; readonly branch: string; readonly step: "confirm" | "dirty" } | null;

/**
 * The board settings' "Orphaned worktrees" list (`board-orphans`): worktrees of deleted cards,
 * removed with the same guarded flow as a card's own (no `--force` unless the owner confirms
 * the discard; the branch deleted with `-d` only when ticked).
 */
export function OrphanWorktrees({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<readonly OrphanWorktree[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [remove, setRemove] = useState<RemoveStep>(null);
  const [deleteBranch, setDeleteBranch] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<readonly OrphanWorktree[] | null> => {
    const r = await call((c) => c.ListOrphanWorktrees({ projectId }));
    if (r.ok) {
      setRows(r.value);
      setError(null);
      return r.value;
    }
    setError(ORPHAN_COPY.loadFailed);
    return null;
  }, [projectId]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const run = async (force: boolean): Promise<void> => {
    if (remove === null) return;
    setBusy(true);
    const r = await call((c) => c.RemoveOrphanWorktree({ worktreeId: remove.id, force, deleteBranch }));
    setBusy(false);
    if (!r.ok) {
      const id = remove.id;
      setRemove(null);
      // The refreshed row decides the copy: half-deleted only when git had started deleting.
      const fresh = await load();
      const stopped = fresh?.some((w) => w.id === id && w.state === "removal-failed") ?? false;
      const removingNow = typeof r.error === "object" && r.error !== null && "reason" in r.error && r.error.reason === "removing";
      setNote(stopped ? ORPHAN_COPY.stopped : removingNow ? ORPHAN_COPY.alreadyRemoving : actionErrorCopy(r.error));
      return;
    }
    const result = r.value;
    if (result.refused === "dirty") {
      setRemove({ ...remove, step: "dirty" });
      return;
    }
    setRemove(null);
    setNote(
      result.refused === "locked"
        ? ORPHAN_COPY.locked
        : result.branchKept === "unmerged"
          ? ORPHAN_COPY.branchKeptUnmerged
          : result.branchKept === "checked-out"
            ? ORPHAN_COPY.branchKeptCheckedOut
            : result.branchDeleted
              ? ORPHAN_COPY.branchDeleted
              : ORPHAN_COPY.removed,
    );
    await load();
  };

  return (
    <>
      <button
        type="button"
        data-testid="board-orphans-open"
        onClick={() => {
          setNote(null);
          setOpen(true);
        }}
        className="h-6 rounded px-1 text-[12px] text-text-muted hover:text-text"
      >
        {ORPHAN_COPY.open}
      </button>
      <Dialog open={open && remove === null} onOpenChange={(next) => (next ? undefined : setOpen(false))}>
        <DialogContent data-testid="board-orphans" className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{ORPHAN_COPY.title}</DialogTitle>
            <DialogDescription>{ORPHAN_COPY.intro}</DialogDescription>
          </DialogHeader>
          {error !== null ? (
            <p role="alert" className="text-[12px] text-danger">
              {error}
            </p>
          ) : rows === null ? null : rows.length === 0 ? (
            <p data-testid="board-orphans-empty" className="text-[13px] text-text-muted">
              {ORPHAN_COPY.empty}
            </p>
          ) : (
            <ul className="flex max-h-72 flex-col gap-2 overflow-y-auto">
              {rows.map((w) => (
                <li
                  key={w.id}
                  data-testid="board-orphan"
                  data-worktree-id={w.id}
                  data-state={w.state}
                  className="flex items-center gap-3 rounded-md border border-border px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <div data-testid="board-orphan-branch" className="truncate font-mono text-[12px] text-text">
                      {w.branch}
                    </div>
                    <div className="truncate font-mono text-[11px] text-text-muted">
                      {`${basename(w.path)} · ${ORPHAN_STATE_LABEL[w.state]}`}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid="board-orphan-remove"
                    disabled={busy || w.state === "removing"}
                    onClick={() => {
                      setDeleteBranch(false);
                      setNote(null);
                      setRemove({ id: w.id, branch: w.branch, step: "confirm" });
                    }}
                  >
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {note !== null ? (
            <p data-testid="board-orphans-note" role="status" className="text-[12px] text-text-muted">
              {note}
            </p>
          ) : null}
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={remove?.step === "confirm"}
        title={ORPHAN_COPY.removeTitle}
        description={`The branch ${remove?.branch ?? ""} and its commits are kept.`}
        confirmLabel="Remove"
        busy={busy}
        testId="orphan-remove-dialog"
        onConfirm={() => void run(false)}
        onCancel={() => setRemove(null)}
      >
        <label className="flex items-center gap-2 text-[13px] text-text">
          <input
            type="checkbox"
            data-testid="orphan-delete-branch"
            checked={deleteBranch}
            onChange={(e) => setDeleteBranch(e.target.checked)}
          />
          {ORPHAN_COPY.deleteBranch}
        </label>
      </ConfirmDialog>
      <ConfirmDialog
        open={remove?.step === "dirty"}
        title={ORPHAN_COPY.removeTitle}
        description={ORPHAN_COPY.removeDirty}
        confirmLabel="Discard changes and remove"
        danger
        busy={busy}
        testId="orphan-remove-dirty-dialog"
        onConfirm={() => void run(true)}
        onCancel={() => setRemove(null)}
      />
    </>
  );
}

const FOLDERS_COPY = {
  open: "Folders",
  title: "Allowed folders",
  intro: "Agents in this project write here without asking. Card worktrees and .aftermath/ always ask.",
  empty: 'No folders yet. Choose "Always allow this folder" on an approval to add one.',
  remove: "Remove",
  loadFailed: "Could not load the allowed folders.",
} as const;

/** The board settings' "Folders" list (`board-allowed-folders`): the folders remembered for the project, each removable. */
export function AllowedFoldersButton({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<readonly AllowedFolder[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    const r = await call((c) => c.ListAllowedFolders({ projectId }));
    if (r.ok) {
      setRows(r.value);
      setError(null);
      return;
    }
    setError(FOLDERS_COPY.loadFailed);
  }, [projectId]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const remove = async (path: string): Promise<void> => {
    setBusy(true);
    const r = await call((c) => c.RemoveAllowedFolder({ projectId, path }));
    setBusy(false);
    if (!r.ok) setError(actionErrorCopy(r.error));
    else await load();
  };

  return (
    <>
      <button
        type="button"
        data-testid="board-allowed-folders-open"
        onClick={() => setOpen(true)}
        className="h-6 rounded px-1 text-[12px] text-text-muted hover:text-text"
      >
        {FOLDERS_COPY.open}
      </button>
      <Dialog open={open} onOpenChange={(next) => (next ? undefined : setOpen(false))}>
        <DialogContent data-testid="board-allowed-folders" className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{FOLDERS_COPY.title}</DialogTitle>
            <DialogDescription>{FOLDERS_COPY.intro}</DialogDescription>
          </DialogHeader>
          {error !== null ? (
            <p role="alert" className="text-[12px] text-danger">
              {error}
            </p>
          ) : rows === null ? null : rows.length === 0 ? (
            <p data-testid="board-allowed-folders-empty" className="text-[13px] text-text-muted">
              {FOLDERS_COPY.empty}
            </p>
          ) : (
            <ul className="flex max-h-72 flex-col gap-2 overflow-y-auto">
              {rows.map((f) => (
                <li
                  key={f.path}
                  data-testid="board-allowed-folder"
                  data-path={f.path}
                  className="flex items-center gap-3 rounded-md border border-border px-3 py-2"
                >
                  <div className="min-w-0 flex-1 truncate font-mono text-[12px] text-text" title={f.path}>
                    {f.path}
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid="board-allowed-folder-remove"
                    disabled={busy}
                    onClick={() => void remove(f.path)}
                  >
                    {FOLDERS_COPY.remove}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

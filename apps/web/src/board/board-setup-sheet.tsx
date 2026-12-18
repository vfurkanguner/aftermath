import type { BoardSetup, DryRunStep } from "@aftermath/contracts";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Icon, type IconName } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { SectionGroup } from "@/components/ui/section";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { actionErrorCopy } from "@/data/board";
import { applyDryRunEvent, runDryRun } from "@/data/board-admin";
import { setBoardColumns, useBoardColumns, useBoardColumnsLoaded } from "@/data/board-columns";
import { call } from "@/data/connection";
import { addProject, useWorkspace } from "@/data/store";
import { openBoard } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { remoteHost } from "@/remote/remote-config";
import { DRY_RUN_COPY, DryRunPanel, type DryRunView } from "./dry-run-panel";
import {
  BOARD_TEMPLATES,
  type BoardTemplateId,
  type SetupDraft,
  type SetupRowId,
  applyFields,
  packageManagerLine,
  rowWarnings,
  scanWarning,
  scannedAgo,
  scriptNames,
  setupDraft,
  templateById,
  templateOf,
  templateWrite,
  workspacesLine,
} from "./board-setup-view";
import { closeBoardSheet } from "./board-sheets";

const COPY = {
  title: "Set up this board",
  sub: "We read the repo so cards run the way your project does",
  project: "Project",
  found: "What we found",
  workflow: "Workflow",
  rescan: "Rescan",
  scanning: "Reading the project…",
  retry: "Try again",
  loadFailed: "Could not read the project.",
  change: "Change",
  done: "Done",
  addProject: "Add a project…",
  ownColumns: "This board's columns",
  cancel: "Cancel",
  create: "Create board",
  rows: {
    packageManager: "Package manager",
    workspaces: "Workspaces",
    scripts: "Scripts",
    e2e: "E2E tests",
    worktreeSetup: "Worktree setup",
    worktreeFiles: "Worktree files",
    services: "Services",
    mergeChecks: "Merge checks",
  } satisfies Record<SetupRowId, string>,
  noScripts: "None found",
  scriptsRoot: "Root package.json",
  scriptsBoth: "Root and workspace package.json",
  noE2e: "None: cards skip the suite",
  noSetup: "None",
  setupDetail: "Runs once in each card worktree, before the agent starts",
  filesDetail: "Gitignored files copied from the checkout into each card worktree and the merge tree",
  noFiles: "None",
  filesHint: "One path per line (.env, apps/ios/Generated)",
  servicesDetail: "Checked before each Test run and merge check; a card waits while one is down",
  noServices: "None",
  servicesHint: "One per line: Postgres 127.0.0.1:5437, or Docker",
  noChecks: "None: cards merge unchecked",
  autoMerge: "Merge automatically",
  autoMergeOff: "A Merge button on each card",
  checksHint: "One command per line",
} as const;

/**
 * Board setup (UI v3 BoardSetupSheetSlack): one screen in three parts. 1 Project (and the machine
 * it lives on); 2 What we found (`DetectBoardSetup`: package manager, workspaces, scripts, the E2E
 * command, the worktree setup, the merge checks, with Rescan), the writable ones editable in place;
 * 3 the workflow template. Create board writes the edits (`ApplyBoardSetup`) and the template's
 * columns (`SetBoardColumns`), then opens the board. P8a: Dry run tries the setup with the screen's
 * edits (`DryRunBoardSetup`: a temp worktree, the setup, the merge checks), nothing written.
 */
export function BoardSetupSheet({ projectId: initialProject, template }: { readonly projectId: string; readonly template?: string }) {
  const workspace = useWorkspace();
  // UI v3 P8a: archived boards are not offered (the one being set up stays).
  const projects = (workspace?.projects.map((e) => e.project) ?? []).filter((p) => p.archivedAt === undefined || p.id === initialProject);
  const [projectId, setProjectId] = useState(initialProject);
  const [setup, setSetup] = useState<BoardSetup | null>(null);
  const [draft, setDraft] = useState<SetupDraft | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [editing, setEditing] = useState<SetupRowId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const board = useBoardColumns(projectId);
  // Create waits for the real columns: the placeholder fixed set must never overwrite custom ones.
  const columnsLoaded = useBoardColumnsLoaded(projectId);
  /** undefined: the board's own columns (or New board's pick). */
  const [chosen, setChosen] = useState<BoardTemplateId | undefined>(templateById(template)?.id);
  /** Picked here (not only carried over from New board, whose Ship code is its default). */
  const [pickedHere, setPickedHere] = useState(false);
  // New board's default never resets a board that has columns of its own.
  const picked = !pickedHere && chosen === "ship" && board.custom ? undefined : chosen;
  const setPicked = (next: BoardTemplateId | undefined): void => {
    setChosen(next);
    setPickedHere(true);
  };
  const [dry, setDry] = useState<DryRunView>({ kind: "idle" });
  const dryAbort = useRef<AbortController | null>(null);
  // Closing the sheet or picking another project stops a dry run (the server removes its worktree).
  useEffect(() => {
    setDry({ kind: "idle" });
    return () => {
      dryAbort.current?.abort();
      dryAbort.current = null;
    };
  }, [projectId]);
  const latest = useRef(initialProject);
  latest.current = projectId;

  const scan = useCallback(
    async (rescan: boolean): Promise<void> => {
      setScanning(true);
      setLoadError(null);
      const r = await call((c) => c.DetectBoardSetup({ projectId, rescan }));
      // Another project was picked meanwhile: its own scan shows.
      if (latest.current !== projectId) return;
      setScanning(false);
      if (!r.ok) {
        setLoadError(COPY.loadFailed);
        return;
      }
      setSetup(r.value);
      setDraft(setupDraft(r.value));
      setEditing(null);
      setNow(Date.now());
    },
    [projectId],
  );

  useEffect(() => {
    setSetup(null);
    setDraft(null);
    void scan(false);
  }, [scan]);

  // "Scanned 4 s ago" stays current while the sheet is open.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(t);
  }, []);

  const current = templateOf(board.columns, board.custom);
  const shown = picked ?? current;
  const chain = (shown === null ? board.columns : (templateById(shown)?.columns ?? board.columns)).map((c) => c.name);

  const create = async (): Promise<void> => {
    if (setup === null || draft === null || busy) return;
    setBusy(true);
    setError(null);
    const fields = applyFields(setup, draft);
    if (Object.keys(fields).length > 0) {
      const r = await call((c) => c.ApplyBoardSetup({ projectId, ...fields }));
      if (!r.ok) {
        setBusy(false);
        setError(actionErrorCopy(r.error));
        return;
      }
    }
    const columns = templateWrite(picked ?? null, board.columns, board.custom);
    if (columns !== null) {
      const r = await setBoardColumns(projectId, columns);
      if (!r.ok) {
        setBusy(false);
        setError(r.error);
        return;
      }
    }
    setBusy(false);
    closeBoardSheet();
    openBoard(projectId);
  };

  const dryRun = async (): Promise<void> => {
    if (dry.kind === "running") {
      dryAbort.current?.abort();
      return;
    }
    if (setup === null || draft === null) return;
    const fields = applyFields(setup, draft);
    const abort = new AbortController();
    dryAbort.current = abort;
    let steps: ReadonlyArray<DryRunStep> = [];
    let ended: boolean | null = null;
    setDry({ kind: "running", steps });
    const error = await runDryRun(
      projectId,
      (e) => {
        if (e.kind === "done") ended = e.ok;
        steps = applyDryRunEvent(steps, e);
        if (!abort.signal.aborted) setDry({ kind: "running", steps });
      },
      abort.signal,
      { worktreeSetup: fields.worktreeSetup, mergeChecks: fields.mergeChecks },
    );
    // A run another one (or another project) replaced leaves the view to its successor.
    if (dryAbort.current !== abort) return;
    dryAbort.current = null;
    if (error !== null) setDry({ kind: "error", steps, message: error });
    else if (ended === null) setDry({ kind: "error", steps, message: DRY_RUN_COPY.stopped });
    else setDry({ kind: "done", steps, ok: ended });
  };

  const pickProject = async (value: string): Promise<void> => {
    if (value !== ADD_PROJECT) {
      setProjectId(value);
      setChosen(templateById(template)?.id);
      setPickedHere(false);
      return;
    }
    const id = await addProject();
    if (id !== null) setProjectId(id);
  };

  const project = projects.find((p) => p.id === projectId);
  const warnings = setup === null ? {} : rowWarnings(setup.warnings);
  const projectWarning = setup === null ? null : scanWarning(setup.warnings);
  const machine = remoteHost()?.hostName ?? "This Mac";

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : closeBoardSheet())}>
      <DialogContent
        data-testid="board-setup-sheet"
        data-project-id={projectId}
        className="flex max-h-5/6 flex-col gap-0 overflow-hidden rounded-dialog border-0 bg-bg p-0 shadow-sheet ring-1 ring-sidebar-line sm:max-w-195"
      >
        <header className="flex shrink-0 flex-col gap-0.5 pt-4.5 pr-12 pb-3 pl-6">
          <DialogTitle className="text-ui-headline font-semibold">{COPY.title}</DialogTitle>
          <DialogDescription className="text-ui-sm text-s3-muted">{COPY.sub}</DialogDescription>
        </header>

        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-6 pt-1.5 pb-4.5">
          <Step n={1} title={COPY.project} />
          <div className="flex gap-2">
            <Select value={projectId} onValueChange={(v) => void pickProject(v)}>
              <SelectTrigger data-testid="board-setup-project" className={cn(FIELD, "min-w-0 flex-1")}>
                <Icon name="folder" size="sm" className="text-s3-muted" />
                <SelectValue>
                  <span className="font-medium">{project?.name ?? projectId}</span>
                  {project === undefined ? null : (
                    <span className="min-w-0 truncate font-mono text-ui-sm text-s3-muted">{project.path}</span>
                  )}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {projects.map((p) => (
                  <SelectItem key={p.id} value={p.id} data-testid="board-setup-project-option">
                    {p.name}
                  </SelectItem>
                ))}
                <SelectSeparator />
                <SelectItem value={ADD_PROJECT} data-testid="board-setup-add-project">
                  {COPY.addProject}
                </SelectItem>
              </SelectContent>
            </Select>
            {/* A project lives on the machine this window runs on: shown, not picked. */}
            <div data-testid="board-setup-machine" className={cn(FIELD, "w-50 shrink-0 text-text")}>
              <Icon name="computer" size="sm" className="text-s3-muted" />
              <span className="min-w-0 flex-1 truncate">{machine}</span>
            </div>
          </div>

          <Step n={2} title={COPY.found}>
            <span data-testid="board-setup-scanned" className="flex items-center gap-1.5 text-ui-sm text-s3-muted">
              {scanning ? <Spinner className="size-3" /> : <Icon name="refresh" size="auto" className="size-3" />}
              {setup === null ? null : scannedAgo(setup.scannedAt, now)}
            </span>
            <Button
              type="button"
              variant="quiet"
              size="xs"
              data-testid="board-setup-rescan"
              disabled={scanning || busy}
              onClick={() => void scan(true)}
            >
              {COPY.rescan}
            </Button>
          </Step>
          {setup === null || draft === null ? (
            <SectionGroup data-testid="board-setup-found">
              <div className="flex min-h-11.5 items-center gap-2.5 px-3 text-ui-base text-s3-muted">
                {loadError === null ? (
                  <>
                    <Spinner className="size-4" />
                    {COPY.scanning}
                  </>
                ) : (
                  <>
                    <Icon name="warning" size="sm" />
                    <span data-testid="board-setup-load-error" className="flex-1">
                      {loadError}
                    </span>
                    <Button type="button" variant="quiet" size="xs" onClick={() => void scan(false)}>
                      {COPY.retry}
                    </Button>
                  </>
                )}
              </div>
            </SectionGroup>
          ) : (
            <Found
              setup={setup}
              draft={draft}
              warnings={warnings}
              projectWarning={projectWarning}
              editing={editing}
              disabled={busy}
              onEdit={setEditing}
              onDraft={(patch) => setDraft((d) => (d === null ? d : { ...d, ...patch }))}
            />
          )}

          <Step n={3} title={COPY.workflow} />
          <div className="flex min-w-0 items-center gap-3">
            <Select
              value={shown ?? OWN}
              onValueChange={(v) => setPicked(v === OWN ? undefined : (templateById(v)?.id ?? undefined))}
            >
              <SelectTrigger data-testid="board-setup-template" size="sm" className="shrink-0 rounded-lg border-0 bg-s3-fill">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {current === null ? <SelectItem value={OWN}>{COPY.ownColumns}</SelectItem> : null}
                {BOARD_TEMPLATES.map((t) => (
                  <SelectItem key={t.id} value={t.id} data-testid="board-setup-template-option">
                    <Icon name={t.icon} size="sm" />
                    {t.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <ol data-testid="board-setup-chain" className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-ui-base text-s3-muted">
              {chain.map((name, i) => (
                <li key={`${i}-${name}`} className="flex shrink-0 items-center gap-1.5">
                  {i === 0 ? null : <Icon name="chevronRight" size="auto" className="size-3" />}
                  <span className="text-text">{name}</span>
                </li>
              ))}
            </ol>
          </div>
        </div>

        {dry.kind === "idle" ? null : (
          <div className="max-h-72 shrink-0 overflow-y-auto px-6 pb-3">
            <DryRunPanel view={dry} />
          </div>
        )}
        <footer className="flex shrink-0 items-center gap-2 border-t border-sidebar-line px-6 py-3.5">
          <span data-testid="board-setup-error" role="status" className="min-w-0 flex-1 truncate text-ui-sm text-danger-text">
            {error ?? <span className="text-s3-muted">{DRY_RUN_COPY.hint}</span>}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="board-setup-dry-run-button"
            className="rounded-md px-3.5"
            disabled={setup === null || busy || scanning}
            onClick={() => void dryRun()}
          >
            {dry.kind === "running" ? <Spinner className="size-3.5" /> : null}
            {dry.kind === "running" ? DRY_RUN_COPY.stop : DRY_RUN_COPY.run}
          </Button>
          <Button type="button" variant="outline" size="sm" className="rounded-md px-3.5" onClick={closeBoardSheet}>
            {COPY.cancel}
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="board-setup-create"
            className="rounded-md px-4"
            disabled={setup === null || !columnsLoaded || busy || scanning}
            onClick={() => void create()}
          >
            {busy ? <Spinner className="size-3.5" /> : null}
            {COPY.create}
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

const ADD_PROJECT = "__add-project";
const OWN = "__own";
const FIELD =
  "flex h-10 items-center gap-2 rounded-field border-0 bg-s3-fill px-3 text-ui-base data-[size=default]:h-10 hover:bg-s3-fill-2";

/** A numbered part's heading ("1 Project"), with what sits on its right. */
function Step({ n, title, children }: { readonly n: number; readonly title: string; readonly children?: ReactNode }) {
  return (
    <div className="flex min-h-6 items-center gap-2">
      <span aria-hidden className="inline-flex size-4.5 items-center justify-center rounded-full bg-s3-fill-2 font-mono text-ui-xs font-semibold">
        {n}
      </span>
      <h3 className="flex-1 text-ui-base font-semibold">{title}</h3>
      {children}
    </div>
  );
}

function Found({
  setup,
  draft,
  warnings,
  projectWarning,
  editing,
  disabled,
  onEdit,
  onDraft,
}: {
  readonly setup: BoardSetup;
  readonly draft: SetupDraft;
  readonly warnings: Partial<Record<SetupRowId, string>>;
  readonly projectWarning: string | null;
  readonly editing: SetupRowId | null;
  readonly disabled: boolean;
  readonly onEdit: (row: SetupRowId | null) => void;
  readonly onDraft: (patch: Partial<SetupDraft>) => void;
}) {
  const pm = packageManagerLine(setup);
  const ws = workspacesLine(setup);
  const scripts = scriptNames(setup);
  const checks = draft.checks.split("\n").filter((l) => l.trim() !== "");
  const labelOf = new Map(setup.mergeChecks.current.concat(setup.mergeChecks.defaults).map((c) => [c.command, c.label]));
  const toggle = (row: SetupRowId) => (editing === row ? onEdit(null) : onEdit(row));
  return (
    <SectionGroup data-testid="board-setup-found">
      {projectWarning === null ? null : (
        <div data-testid="board-setup-project-warning" className="flex min-h-11.5 items-center gap-2.5 px-3 text-ui-base">
          <Icon name="warning" size="sm" />
          {projectWarning}
        </div>
      )}
      <Row id="packageManager" warning={warnings.packageManager} detail={pm.detail}>
        <span className="font-medium">{pm.value}</span>
      </Row>
      <Row id="workspaces" detail={ws.detail}>
        <span className="font-medium">{ws.value}</span>
        {ws.runner === null ? null : <span className="text-s3-muted">· {ws.runner}</span>}
      </Row>
      <Row id="scripts" warning={warnings.scripts} detail={setup.workspaceScripts.length > 0 ? COPY.scriptsBoth : COPY.scriptsRoot}>
        {scripts.length === 0 ? (
          <span className="text-s3-muted">{COPY.noScripts}</span>
        ) : (
          scripts.map((s) => (
            <span key={s} className="inline-flex h-5.5 items-center rounded-md bg-s3-fill px-1.75 font-mono text-ui-xs">
              {s}
            </span>
          ))
        )}
      </Row>
      <Row
        id="e2e"
        warning={warnings.e2e}
        detail={setup.e2e.configFile ?? undefined}
        editing={editing === "e2e"}
        disabled={disabled}
        onToggle={() => toggle("e2e")}
        editor={
          <Input
            data-testid="board-setup-e2e-input"
            autoFocus
            className="h-8 font-mono text-ui-sm"
            value={draft.e2eCommand}
            placeholder={setup.e2e.defaultCommand}
            onChange={(e) => onDraft({ e2eCommand: e.target.value })}
          />
        }
      >
        {draft.e2eCommand.trim() === "" ? <span className="text-s3-muted">{COPY.noE2e}</span> : <Code>{draft.e2eCommand}</Code>}
      </Row>
      <Row
        id="worktreeSetup"
        detail={COPY.setupDetail}
        editing={editing === "worktreeSetup"}
        disabled={disabled}
        onToggle={() => toggle("worktreeSetup")}
        editor={
          <Input
            data-testid="board-setup-worktree-input"
            autoFocus
            className="h-8 font-mono text-ui-sm"
            value={draft.worktreeSetup}
            placeholder={setup.worktreeSetup.suggested}
            onChange={(e) => onDraft({ worktreeSetup: e.target.value })}
          />
        }
      >
        {draft.worktreeSetup.trim() === "" ? <span className="text-s3-muted">{COPY.noSetup}</span> : <Code>{draft.worktreeSetup}</Code>}
      </Row>
      {setup.worktreeFiles === undefined ? null : (
        <Row
          id="worktreeFiles"
          detail={COPY.filesDetail}
          editing={editing === "worktreeFiles"}
          disabled={disabled}
          onToggle={() => toggle("worktreeFiles")}
          editor={
            <Textarea
              data-testid="board-setup-files-input"
              autoFocus
              rows={Math.max(3, draft.worktreeFiles.split("\n").length + 1)}
              className="font-mono text-ui-sm"
              value={draft.worktreeFiles}
              placeholder={setup.worktreeFiles.suggested || COPY.filesHint}
              onChange={(e) => onDraft({ worktreeFiles: e.target.value })}
            />
          }
        >
          {draft.worktreeFiles.trim() === "" ? (
            <span className="text-s3-muted">{COPY.noFiles}</span>
          ) : (
            <Code>{draft.worktreeFiles.trim().split("\n").join(", ")}</Code>
          )}
        </Row>
      )}
      {setup.services === undefined ? null : (
        <Row
          id="services"
          detail={COPY.servicesDetail}
          editing={editing === "services"}
          disabled={disabled}
          onToggle={() => toggle("services")}
          editor={
            <Textarea
              data-testid="board-setup-services-input"
              autoFocus
              rows={Math.max(3, draft.services.split("\n").length + 1)}
              className="font-mono text-ui-sm"
              value={draft.services}
              placeholder={setup.services.suggested || COPY.servicesHint}
              onChange={(e) => onDraft({ services: e.target.value })}
            />
          }
        >
          {draft.services.trim() === "" ? (
            <span className="text-s3-muted">{COPY.noServices}</span>
          ) : (
            <Code>{draft.services.trim().split("\n").join(", ")}</Code>
          )}
        </Row>
      )}
      <Row
        id="mergeChecks"
        warning={warnings.mergeChecks}
        detail={draft.autoMerge ? COPY.autoMerge : COPY.autoMergeOff}
        editing={editing === "mergeChecks"}
        disabled={disabled}
        onToggle={() => toggle("mergeChecks")}
        editor={
          <div className="flex flex-col gap-2">
            <Textarea
              data-testid="board-setup-checks-input"
              autoFocus
              rows={Math.max(3, checks.length + 1)}
              className="font-mono text-ui-sm"
              value={draft.checks}
              placeholder={COPY.checksHint}
              onChange={(e) => onDraft({ checks: e.target.value })}
            />
            <label className="flex items-center gap-2 text-ui-sm">
              <Switch
                data-testid="board-setup-auto-merge"
                checked={draft.autoMerge}
                onCheckedChange={(on) => onDraft({ autoMerge: on })}
              />
              {COPY.autoMerge}
            </label>
          </div>
        }
      >
        {checks.length === 0 ? (
          <span className="text-s3-muted">{COPY.noChecks}</span>
        ) : (
          <span className="min-w-0 truncate">{checks.map((c) => labelOf.get(c.trim()) ?? c.trim()).join(" · ")}</span>
        )}
      </Row>
    </SectionGroup>
  );
}

const ROW_ICON = { ok: "check", warning: "warning" } as const satisfies Record<string, IconName>;

/**
 * One finding: its status icon, label, what was found (and the line under it), and Change for the
 * ones the setup writes, which opens the editor in place.
 */
function Row({
  id,
  warning,
  detail,
  editing = false,
  disabled = false,
  onToggle,
  editor,
  children,
}: {
  readonly id: SetupRowId;
  readonly warning?: string | undefined;
  readonly detail?: string | undefined;
  readonly editing?: boolean;
  readonly disabled?: boolean;
  readonly onToggle?: () => void;
  readonly editor?: ReactNode;
  readonly children: ReactNode;
}) {
  const sub = warning ?? detail;
  return (
    <div
      data-testid={`board-setup-row-${id}`}
      data-warning={warning === undefined ? undefined : "true"}
      className="flex min-h-11.5 items-center gap-2.5 py-1.5 pr-2 pl-3 text-ui-base"
    >
      <Icon name={warning === undefined ? ROW_ICON.ok : ROW_ICON.warning} size="sm" className="shrink-0 text-text" />
      <span className="w-29.5 shrink-0 text-s3-muted">{COPY.rows[id]}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        {editing ? (
          editor
        ) : (
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">{children}</span>
        )}
        {sub === undefined || editing ? null : <span className="truncate text-ui-xs text-s3-muted">{sub}</span>}
      </span>
      {onToggle === undefined ? null : (
        <Button
          type="button"
          variant="quiet"
          size="xs"
          data-testid={`board-setup-change-${id}`}
          disabled={disabled}
          className="shrink-0"
          onClick={onToggle}
        >
          {editing ? COPY.done : id === "mergeChecks" ? "Edit" : COPY.change}
        </Button>
      )}
    </div>
  );
}

function Code({ children }: { readonly children: ReactNode }) {
  return <code className="min-w-0 truncate rounded-sm bg-s3-fill px-1.5 py-px font-mono text-ui-xs">{children}</code>;
}

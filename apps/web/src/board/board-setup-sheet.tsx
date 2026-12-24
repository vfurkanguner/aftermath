import type { BoardSetup, BoardSetupProposal, BoardSetupRun, DryRunStep } from "@aftermath/contracts";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { AgentLogoMark } from "@/components/agent-logo";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Icon, type IconName } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { SectionGroup } from "@/components/ui/section";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { actionErrorCopy } from "@/data/board";
import { applyDryRunEvent, runDryRun } from "@/data/board-admin";
import { setBoardColumns, useBoardColumns, useBoardColumnsLoaded } from "@/data/board-columns";
import { boardSetupAgentState, cancelBoardSetupAgent, SETUP_POLL_MS, startBoardSetupAgent } from "@/data/board-setup-agent";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { openBoard, openThread } from "@/dock/dock-store";
import { remoteHost } from "@/remote/remote-config";
import { agentName } from "./card-footer-view";
import { DRY_RUN_COPY, DryRunPanel, type DryRunView } from "./dry-run-panel";
import {
  BOARD_TEMPLATES,
  type BoardTemplateId,
  type SetupDraft,
  applyFields,
  elapsed,
  packageManagerLine,
  parseChecks,
  proposalDraft,
  withEnvironment,
  proposedManager,
  rowWarnings,
  scanWarning,
  setupDraft,
  startingTemplate,
  templateById,
  templateOf,
  templateWrite,
} from "./board-setup-view";
import { closeBoardSheet } from "./board-sheets";

const COPY = {
  title: (name: string) => `Set up ${name}`,
  reading: "Agent is reading the repo…",
  starting: "Starting the agent…",
  proposed: (agent: string, ago: string) => `${agent} proposed this setup · ${ago}`,
  runAgain: "Run again",
  openChat: "Open thread",
  ask: "Ask the agent",
  tryIt: "Try it",
  stop: "Stop",
  cancel: "Cancel",
  apply: "Apply",
  edit: "Edit",
  done: "Done",
  retry: "Try again",
  detected: "Showing what we detected.",
  loadFailed: "Could not read the project.",
  ownColumns: "This board's columns",
  rows: {
    packageManager: "Package manager",
    worktreeSetup: "Worktree setup",
    worktreeFiles: "Worktree files",
    services: "Services",
    mergeChecks: "Merge checks",
    e2e: "E2E tests",
    merge: "Merge",
    workflow: "Workflow",
    environment: "Environment",
  },
  noE2e: "None: cards skip the suite",
  noSetup: "None",
  setupDetail: "Runs once in each card worktree",
  filesDetail: "Gitignored files copied from the checkout into each card worktree and the merge tree",
  noFiles: "None",
  filesHint: "One path per line (.env, apps/ios/Generated)",
  servicesDetail: "Checked before each Test run and merge check; a card waits while one is down",
  noServices: "None",
  servicesHint: "One per line: Postgres 127.0.0.1:5437, or Docker",
  noChecks: "None: cards merge unchecked",
  autoMerge: "Automatically",
  autoMergeOff: "A Merge button on each card",
  autoMergeSwitch: "Merge automatically",
  checksHint: "One command per line",
  checksFound: "From your scripts",
} as const;

type RowId = keyof typeof COPY.rows;

/** Where the sheet is: the agent at work, its proposal, or the detection it falls back to. */
type Phase =
  | { readonly kind: "starting" }
  | { readonly kind: "working"; readonly run: BoardSetupRun }
  | { readonly kind: "proposal"; readonly run: BoardSetupRun; readonly proposal: BoardSetupProposal }
  | { readonly kind: "fallback"; readonly note: string; readonly run: BoardSetupRun | null };

const phaseOf = (run: BoardSetupRun): Phase =>
  run.state === "working"
    ? { kind: "working", run }
    : run.state === "proposed" && run.proposal !== undefined
      ? { kind: "proposal", run, proposal: run.proposal }
      : { kind: "fallback", note: `${run.error ?? ""} ${COPY.detected}`.trim(), run };

const agoCopy = (at: string | undefined, now: number): string => {
  const t = at === undefined ? Number.NaN : Date.parse(at);
  if (Number.isNaN(t)) return "just now";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};

/**
 * Board setup (UI v3 BoardSetupSheetSlack; owner decision 2026-12-19: the agent finds the setup and
 * brings it). Opening the sheet starts a read-only turn of the board's default agent in the project
 * (`StartBoardSetupAgent`): "Agent is reading the repo…" with its live steps, then its proposal row
 * by row (value and the reason it found), each editable in place. Apply writes it (`ApplyBoardSetup`,
 * and the workflow's columns through `SetBoardColumns`); Try it is the dry run; Ask the agent opens
 * the setup chat. No account, or a turn that fails: the detection (`DetectBoardSetup`) with a note.
 * A proposal not yet applied is shown again on the next open (Run again starts afresh).
 */
export function BoardSetupSheet({ projectId, template }: { readonly projectId: string; readonly template?: string }) {
  const workspace = useWorkspace();
  const project = workspace?.projects.find((e) => e.project.id === projectId)?.project;
  const [setup, setSetup] = useState<BoardSetup | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "starting" });
  const [draft, setDraft] = useState<SetupDraft | null>(null);
  const [editing, setEditing] = useState<RowId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const board = useBoardColumns(projectId);
  // Apply waits for the real columns: the placeholder fixed set must never overwrite custom ones.
  const columnsLoaded = useBoardColumnsLoaded(projectId);
  const fromNewBoard = templateById(template)?.id;
  /** The owner's own pick of a workflow (undefined: not picked here). */
  const [picked, setPicked] = useState<{ readonly id: BoardTemplateId | undefined } | null>(null);
  const [dry, setDry] = useState<DryRunView>({ kind: "idle" });
  const dryAbort = useRef<AbortController | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      dryAbort.current?.abort();
    };
  }, []);

  const detect = useCallback(async (): Promise<void> => {
    setLoadError(null);
    const r = await call((c) => c.DetectBoardSetup({ projectId, rescan: false }));
    if (!alive.current) return;
    if (!r.ok) setLoadError(COPY.loadFailed);
    else setSetup(r.value);
  }, [projectId]);

  const enter = useCallback((next: Phase): void => {
    setPhase(next);
    setEditing(null);
    setPicked(null);
    if (next.kind === "proposal") setDraft(proposalDraft(next.proposal));
    else if (next.kind === "fallback") setDraft(null);
  }, []);

  const start = useCallback(async (): Promise<void> => {
    setPhase({ kind: "starting" });
    setError(null);
    setDry({ kind: "idle" });
    const r = await startBoardSetupAgent(projectId);
    if (!alive.current) return;
    if (r.ok) enter(phaseOf(r.run));
    else enter({ kind: "fallback", note: r.message, run: null });
  }, [projectId, enter]);

  // Opening: a run at work is followed; a proposal not applied yet is shown again; else the agent starts.
  useEffect(() => {
    void detect();
    void (async () => {
      const state = await boardSetupAgentState(projectId);
      if (!alive.current) return;
      const run = state?.run ?? null;
      const unapplied =
        run !== null &&
        run.state === "proposed" &&
        run.proposedAt !== undefined &&
        (state?.lastSetUpAt === null || state?.lastSetUpAt === undefined || run.proposedAt > state.lastSetUpAt);
      if (run !== null && (run.state === "working" || unapplied)) enter(phaseOf(run));
      else await start();
    })();
  }, [projectId, detect, start, enter]);

  // While the agent works, its steps and then its outcome.
  const working = phase.kind === "working";
  useEffect(() => {
    if (!working) return;
    const t = setInterval(() => {
      void boardSetupAgentState(projectId).then((s) => {
        if (!alive.current || s?.run == null) return;
        const run = s.run;
        if (run.state === "working") setPhase((p) => (p.kind === "working" ? { kind: "working", run } : p));
        else enter(phaseOf(run));
      });
    }, SETUP_POLL_MS);
    return () => clearInterval(t);
  }, [working, projectId, enter]);

  // The fallback edits the detection.
  useEffect(() => {
    if (phase.kind === "fallback" && draft === null && setup !== null) setDraft(setupDraft(setup));
  }, [phase.kind, draft, setup]);
  // AFT-596: a proposal's draft takes the detection's worktree files and services once it is read.
  useEffect(() => {
    if (draft !== null && setup !== null && (draft.worktreeFiles === null || draft.services === null)) setDraft(withEnvironment(draft, setup));
  }, [draft, setup]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, []);

  const suggested = phase.kind === "proposal" ? phase.proposal.template.value : undefined;
  const chosen = picked !== null ? picked.id : startingTemplate(fromNewBoard, suggested, board.custom);
  const current = templateOf(board.columns, board.custom);
  const shown = chosen ?? current;
  const chain = (shown === null ? board.columns : (templateById(shown)?.columns ?? board.columns)).map((c) => c.name);

  const ready = setup !== null && draft !== null && (phase.kind === "proposal" || phase.kind === "fallback");

  const apply = async (): Promise<void> => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    const fields = applyFields(setup, draft);
    // Always written (an apply is what "Last set up" records), even when nothing changed.
    const r = await call((c) => c.ApplyBoardSetup({ projectId, ...fields }));
    if (!r.ok) {
      setBusy(false);
      setError(actionErrorCopy(r.error));
      return;
    }
    const columns = templateWrite(chosen ?? null, board.columns, board.custom);
    if (columns !== null) {
      const w = await setBoardColumns(projectId, columns);
      if (!w.ok) {
        setBusy(false);
        setError(w.error);
        return;
      }
    }
    setBusy(false);
    closeBoardSheet();
    openBoard(projectId);
  };

  const tryIt = async (): Promise<void> => {
    if (dry.kind === "running") {
      dryAbort.current?.abort();
      return;
    }
    if (!ready) return;
    const abort = new AbortController();
    dryAbort.current = abort;
    let steps: ReadonlyArray<DryRunStep> = [];
    let ended: boolean | null = null;
    setDry({ kind: "running", steps });
    const failure = await runDryRun(
      projectId,
      (e) => {
        if (e.kind === "done") ended = e.ok;
        steps = applyDryRunEvent(steps, e);
        if (!abort.signal.aborted) setDry({ kind: "running", steps });
      },
      abort.signal,
      { worktreeSetup: draft.worktreeSetup.trim(), mergeChecks: [...parseChecks(draft.checks)] },
    );
    if (dryAbort.current !== abort || !alive.current) return;
    dryAbort.current = null;
    if (failure !== null) setDry({ kind: "error", steps, message: failure });
    else if (ended === null) setDry({ kind: "error", steps, message: DRY_RUN_COPY.stopped });
    else setDry({ kind: "done", steps, ok: ended });
  };

  const run = phase.kind === "starting" ? null : phase.run;
  const openChat = (): void => {
    if (run === null) return;
    closeBoardSheet();
    openThread(run.threadId, projectId);
  };

  const machine = remoteHost()?.hostName ?? "This Mac";
  const name = project?.name ?? projectId;

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : closeBoardSheet())}>
      <DialogContent
        data-testid="board-setup-sheet"
        data-project-id={projectId}
        data-phase={phase.kind}
        className="flex max-h-5/6 flex-col gap-0 overflow-hidden rounded-dialog border-0 bg-bg p-0 shadow-sheet ring-1 ring-sidebar-line sm:max-w-195"
      >
        <header className="flex shrink-0 flex-col gap-0.5 pt-4.5 pr-12 pb-3.5 pl-6">
          <DialogTitle className="text-ui-headline font-semibold">{COPY.title(name)}</DialogTitle>
          <DialogDescription className="truncate font-mono text-ui-sm text-s3-muted">
            {project?.path ?? ""} · {machine}
          </DialogDescription>
        </header>

        <div className="flex min-h-0 flex-col gap-3.5 overflow-y-auto px-6 pt-1 pb-5">
          {phase.kind === "starting" || phase.kind === "working" ? (
            <Working phase={phase} now={now} />
          ) : phase.kind === "proposal" ? (
            draft === null ? null : (
              <Proposal
                run={phase.run}
                proposal={phase.proposal}
                setup={setup}
                draft={draft}
                editing={editing}
                disabled={busy}
                now={now}
                workflow={<Workflow shown={shown} current={current} chain={chain} onPick={(id) => setPicked({ id })} />}
                onEdit={setEditing}
                onDraft={(patch) => setDraft((d) => (d === null ? d : { ...d, ...patch }))}
                onRunAgain={() => void start()}
              />
            )
          ) : (
            <Fallback
              note={phase.note}
              setup={setup}
              loadError={loadError}
              draft={draft}
              editing={editing}
              disabled={busy}
              workflow={<Workflow shown={shown} current={current} chain={chain} onPick={(id) => setPicked({ id })} />}
              onEdit={setEditing}
              onDraft={(patch) => setDraft((d) => (d === null ? d : { ...d, ...patch }))}
              onRetry={() => void (setup === null ? detect() : start())}
            />
          )}
        </div>

        {dry.kind === "idle" ? null : (
          <div className="max-h-72 shrink-0 overflow-y-auto px-6 pb-3">
            <DryRunPanel view={dry} />
          </div>
        )}
        <footer className="flex shrink-0 items-center gap-2 border-t border-sidebar-line px-6 py-3.5">
          {phase.kind === "working" ? (
            <Button type="button" variant="quiet" size="sm" data-testid="board-setup-open-chat" onClick={openChat}>
              <Icon name="chatCircle" size="sm" />
              {COPY.openChat}
            </Button>
          ) : phase.kind === "proposal" ? (
            <Button type="button" variant="quiet" size="sm" data-testid="board-setup-ask" onClick={openChat}>
              <Icon name="chatCircle" size="sm" />
              {COPY.ask}
            </Button>
          ) : null}
          <span data-testid="board-setup-error" role="status" className="min-w-0 flex-1 truncate text-ui-sm text-danger-text">
            {error}
          </span>
          {phase.kind === "starting" || phase.kind === "working" ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="board-setup-cancel"
              className="rounded-md px-3.5"
              disabled={phase.kind === "starting"}
              onClick={() => void cancelBoardSetupAgent(projectId)}
            >
              {COPY.cancel}
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="board-setup-dry-run-button"
                className="rounded-md px-3.5"
                disabled={!ready || busy}
                onClick={() => void tryIt()}
              >
                {dry.kind === "running" ? <Spinner className="size-3.5" /> : <Icon name="test" size="sm" />}
                {dry.kind === "running" ? COPY.stop : COPY.tryIt}
              </Button>
              <Button type="button" variant="outline" size="sm" className="rounded-md px-3.5" onClick={closeBoardSheet}>
                {COPY.cancel}
              </Button>
              <Button
                type="button"
                size="sm"
                data-testid="board-setup-create"
                className="rounded-md px-4"
                disabled={!ready || !columnsLoaded || busy}
                onClick={() => void apply()}
              >
                {busy ? <Spinner className="size-3.5" /> : null}
                {COPY.apply}
              </Button>
            </>
          )}
        </footer>
      </DialogContent>
    </Dialog>
  );
}

/** "Agent is reading the repo…": its tool calls as they come, the running one last. */
function Working({ phase, now }: { readonly phase: Extract<Phase, { kind: "starting" | "working" }>; readonly now: number }) {
  const run = phase.kind === "working" ? phase.run : null;
  return (
    <div data-testid="board-setup-working" className="flex flex-col gap-3.5">
      <div className="flex min-h-7 items-center gap-2.5">
        <Spinner className="size-4" />
        <span className="flex-1 text-ui-md font-medium">{run === null ? COPY.starting : COPY.reading}</span>
        {run === null ? null : (
          <span className="flex items-center gap-1.5 text-ui-sm text-s3-muted">
            <AgentLogoMark agent={run.agent} size="sm" />
            {agentName(run.agent)} · {elapsed(run.startedAt, now)}
          </span>
        )}
      </div>
      {run === null || run.steps.length === 0 ? null : (
        <SectionGroup>
          {run.steps.map((s, i) => (
            <div
              key={`${i}-${s.verb}`}
              data-testid="board-setup-step"
              data-done={s.done ? "true" : "false"}
              className="flex min-h-8.5 items-center gap-2.5 px-3.5 text-ui-sm"
            >
              {s.done ? <Icon name="check" size="sm" className="text-s3-muted" /> : <Spinner className="size-3.5" />}
              <span className="w-14 shrink-0 text-s3-muted">{s.verb}</span>
              <span className="min-w-0 flex-1 truncate font-mono">{s.target}</span>
            </div>
          ))}
        </SectionGroup>
      )}
    </div>
  );
}

type RowsProps = {
  readonly setup: BoardSetup | null;
  readonly draft: SetupDraft;
  readonly editing: RowId | null;
  readonly disabled: boolean;
  readonly workflow: ReactNode;
  readonly onEdit: (row: RowId | null) => void;
  readonly onDraft: (patch: Partial<SetupDraft>) => void;
};

/** The agent's proposal: each row's value and the reason it gave; the writable ones edit in place. */
function Proposal({
  run,
  proposal,
  now,
  onRunAgain,
  ...rows
}: RowsProps & {
  readonly run: BoardSetupRun;
  readonly proposal: BoardSetupProposal;
  readonly now: number;
  readonly onRunAgain: () => void;
}) {
  const checkReasons = [...new Set(proposal.mergeChecks.map((c) => c.reason).filter((r) => r !== ""))].join(" · ");
  const labels = new Map(proposal.mergeChecks.map((c) => [c.command, c.label]));
  return (
    <div data-testid="board-setup-proposal" className="flex flex-col gap-3.5">
      <div className="flex min-h-6 items-center gap-2 text-ui-sm text-s3-muted">
        <AgentLogoMark agent={run.agent} size="sm" />
        <span className="flex-1">{COPY.proposed(agentName(run.agent), agoCopy(run.proposedAt, now))}</span>
        <Button type="button" variant="quiet" size="xs" data-testid="board-setup-rerun" disabled={rows.disabled} onClick={onRunAgain}>
          {COPY.runAgain}
        </Button>
      </div>
      <SetupRows
        {...rows}
        reasons={{
          packageManager: proposal.packageManager.reason,
          worktreeSetup: proposal.worktreeSetup.reason,
          worktreeFiles: COPY.filesDetail,
          services: COPY.servicesDetail,
          mergeChecks: checkReasons,
          e2e: proposal.e2eCommand.reason,
          merge: proposal.autoMerge.reason,
          workflow: proposal.template.reason,
        }}
        packageManager={proposedManager(proposal)}
        labels={labels}
        environment={proposal.environment}
      />
      {proposal.warnings.map((w) => (
        <Note key={`w-${w}`} icon="warning" testId="board-setup-warning">
          {w}
        </Note>
      ))}
      {proposal.questions.map((q) => (
        <Note key={`q-${q}`} icon="chatCircle" testId="board-setup-question">
          {q}
        </Note>
      ))}
    </div>
  );
}

/** No agent (or its turn failed): the detection, with why. */
function Fallback({
  note,
  setup,
  loadError,
  draft,
  onRetry,
  ...rows
}: Omit<RowsProps, "draft"> & {
  readonly note: string;
  readonly loadError: string | null;
  readonly draft: SetupDraft | null;
  readonly onRetry: () => void;
}) {
  const warnings = setup === null ? {} : rowWarnings(setup.warnings);
  const projectWarning = setup === null ? null : scanWarning(setup.warnings);
  const labels = new Map((setup?.mergeChecks.current ?? []).concat(setup?.mergeChecks.defaults ?? []).map((c) => [c.command, c.label]));
  return (
    <div data-testid="board-setup-fallback" className="flex flex-col gap-3.5">
      <Note icon="info" testId="board-setup-note" action={<RetryButton onClick={onRetry} />}>
        {loadError ?? projectWarning ?? note}
      </Note>
      {setup === null || draft === null ? (
        loadError === null ? (
          <div className="flex min-h-11.5 items-center gap-2.5 px-3 text-ui-base text-s3-muted">
            <Spinner className="size-4" />
          </div>
        ) : null
      ) : (
        <SetupRows
          {...rows}
          setup={setup}
          draft={draft}
          reasons={{
            packageManager: warnings.packageManager ?? packageManagerLine(setup).detail,
            worktreeSetup: COPY.setupDetail,
            worktreeFiles: COPY.filesDetail,
            services: COPY.servicesDetail,
            mergeChecks: warnings.mergeChecks ?? COPY.checksFound,
            e2e: warnings.e2e ?? setup.e2e.configFile ?? undefined,
          }}
          packageManager={packageManagerLine(setup).value}
          labels={labels}
          environment={[]}
        />
      )}
    </div>
  );
}

function RetryButton({ onClick }: { readonly onClick: () => void }) {
  return (
    <Button type="button" variant="quiet" size="xs" data-testid="board-setup-retry" className="-my-0.5" onClick={onClick}>
      {COPY.retry}
    </Button>
  );
}

function Note({
  icon,
  testId,
  action,
  children,
}: {
  readonly icon: IconName;
  readonly testId: string;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div data-testid={testId} className="flex items-start gap-2.5 rounded-card bg-s3-fill px-3 py-2.5 text-ui-sm leading-snug">
      <Icon name={icon} size="sm" className="mt-px shrink-0" />
      <span className="min-w-0 flex-1">{children}</span>
      {action}
    </div>
  );
}

/** The workflow picker and its columns, as the Workflow row's value. */
function Workflow({
  shown,
  current,
  chain,
  onPick,
}: {
  readonly shown: BoardTemplateId | null;
  readonly current: BoardTemplateId | null;
  readonly chain: ReadonlyArray<string>;
  readonly onPick: (id: BoardTemplateId | undefined) => void;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <Select value={shown ?? OWN} onValueChange={(v) => onPick(v === OWN ? undefined : (templateById(v)?.id ?? undefined))}>
        <SelectTrigger data-testid="board-setup-template" size="sm" className="h-7 shrink-0 rounded-lg border-0 bg-s3-fill">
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
      <span data-testid="board-setup-chain" className="min-w-0 truncate text-ui-sm text-s3-muted">
        {chain.join(" → ")}
      </span>
    </span>
  );
}

const OWN = "__own";

/** The rows both the proposal and the fallback show. */
function SetupRows({
  draft,
  editing,
  disabled,
  workflow,
  onEdit,
  onDraft,
  reasons,
  packageManager,
  labels,
  environment,
}: RowsProps & {
  readonly reasons: Partial<Record<RowId, string | undefined>>;
  readonly packageManager: string;
  readonly labels: ReadonlyMap<string, string>;
  readonly environment: ReadonlyArray<string>;
}) {
  const checks = parseChecks(draft.checks);
  const toggle = (row: RowId) => (editing === row ? onEdit(null) : onEdit(row));
  const editable = (row: RowId) => ({ editing: editing === row, disabled, onToggle: () => toggle(row) });
  return (
    <SectionGroup data-testid="board-setup-rows">
      <Row id="packageManager" reason={reasons.packageManager}>
        <span className="font-medium">{packageManager}</span>
      </Row>
      <Row
        id="worktreeSetup"
        reason={reasons.worktreeSetup}
        {...editable("worktreeSetup")}
        editor={
          <Input
            data-testid="board-setup-worktree-input"
            autoFocus
            className="h-8 font-mono text-ui-sm"
            value={draft.worktreeSetup}
            onChange={(e) => onDraft({ worktreeSetup: e.target.value })}
          />
        }
      >
        {draft.worktreeSetup.trim() === "" ? <span className="text-s3-muted">{COPY.noSetup}</span> : <Code>{draft.worktreeSetup}</Code>}
      </Row>
      {draft.worktreeFiles === null ? null : (
        <Row
          id="worktreeFiles"
          reason={reasons.worktreeFiles}
          {...editable("worktreeFiles")}
          editor={
            <Textarea
              data-testid="board-setup-files-input"
              autoFocus
              rows={Math.max(3, draft.worktreeFiles.split("\n").length + 1)}
              className="font-mono text-ui-sm"
              value={draft.worktreeFiles}
              placeholder={COPY.filesHint}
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
      {draft.services === null ? null : (
        <Row
          id="services"
          reason={reasons.services}
          {...editable("services")}
          editor={
            <Textarea
              data-testid="board-setup-services-input"
              autoFocus
              rows={Math.max(3, draft.services.split("\n").length + 1)}
              className="font-mono text-ui-sm"
              value={draft.services}
              placeholder={COPY.servicesHint}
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
        reason={reasons.mergeChecks}
        {...editable("mergeChecks")}
        editor={
          <Textarea
            data-testid="board-setup-checks-input"
            autoFocus
            rows={Math.max(3, checks.length + 1)}
            className="font-mono text-ui-sm"
            value={draft.checks}
            placeholder={COPY.checksHint}
            onChange={(e) => onDraft({ checks: e.target.value })}
          />
        }
      >
        {checks.length === 0 ? (
          <span className="text-s3-muted">{COPY.noChecks}</span>
        ) : (
          <span className="min-w-0 truncate">{checks.map((c) => labels.get(c) ?? c).join(" · ")}</span>
        )}
      </Row>
      <Row
        id="e2e"
        reason={reasons.e2e}
        {...editable("e2e")}
        editor={
          <Input
            data-testid="board-setup-e2e-input"
            autoFocus
            className="h-8 font-mono text-ui-sm"
            value={draft.e2eCommand}
            onChange={(e) => onDraft({ e2eCommand: e.target.value })}
          />
        }
      >
        {draft.e2eCommand.trim() === "" ? <span className="text-s3-muted">{COPY.noE2e}</span> : <Code>{draft.e2eCommand}</Code>}
      </Row>
      <Row
        id="merge"
        reason={reasons.merge}
        {...editable("merge")}
        editor={
          <label className="flex h-8 items-center gap-2 text-ui-sm">
            <Switch data-testid="board-setup-auto-merge" checked={draft.autoMerge} onCheckedChange={(on) => onDraft({ autoMerge: on })} />
            {COPY.autoMergeSwitch}
          </label>
        }
      >
        <span className="font-medium">{draft.autoMerge ? COPY.autoMerge : COPY.autoMergeOff}</span>
      </Row>
      <Row id="workflow" reason={reasons.workflow}>
        {workflow}
      </Row>
      {environment.length === 0 ? null : (
        <Row id="environment">
          <span className="flex min-w-0 flex-col gap-0.5">
            {environment.map((e) => (
              <span key={e} className="min-w-0 truncate">
                {e}
              </span>
            ))}
          </span>
        </Row>
      )}
    </SectionGroup>
  );
}

/** One row: its label, the value (or its editor) with the reason under it, and Edit / Done. */
function Row({
  id,
  reason,
  editing = false,
  disabled = false,
  onToggle,
  editor,
  children,
}: {
  readonly id: RowId;
  readonly reason?: string | undefined;
  readonly editing?: boolean;
  readonly disabled?: boolean;
  readonly onToggle?: () => void;
  readonly editor?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div
      data-testid={`board-setup-row-${id}`}
      className="flex min-h-12 items-center gap-3 py-1.75 pr-2 pl-3.5 text-ui-base"
    >
      <span className="w-32 shrink-0 text-s3-muted">{COPY.rows[id]}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.75">
        {editing ? editor : <span className="flex min-w-0 flex-wrap items-center gap-1.5">{children}</span>}
        {reason === undefined || reason === "" ? null : <span className="truncate text-ui-xs text-s3-muted">{reason}</span>}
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
          {editing ? COPY.done : COPY.edit}
        </Button>
      )}
    </div>
  );
}

function Code({ children }: { readonly children: ReactNode }) {
  return <code className="min-w-0 truncate rounded-sm bg-s3-fill px-1.5 py-px font-mono text-ui-xs">{children}</code>;
}

import {
  AGENT_ENV_ALLOW_INPUT_MAX,
  AGENT_ENV_ALLOW_MAX,
  AGENT_ENV_ALLOW_SUGGESTIONS,
  AGENT_RUN_DEPTH_COPY,
  AGENT_RUN_DEPTH_MAX,
  AGENT_RUN_DEPTH_MIN,
  AUTO_PIPELINE_COPY,
  UPDATE_FROM_MAIN_COPY,
  UPDATE_FROM_MAIN_DEFAULT,
  AUTO_ROUNDS_MAX,
  AUTO_ROUNDS_MIN,
  WATCHDOG_MIN_MAX,
  WATCHDOG_MIN_MIN,
  type WatchdogLimits,
  agentEnvAllowIssue,
  type AllowedFolder,
  type BoardPresets,
  type BoardSettings as BoardSettingsData,
  formatAgentEnvAllow,
  LET_AGENTS_MANAGE_CARDS_COPY,
  MAX_RUNNING_MAX,
  MAX_RUNNING_MIN,
  PROJECT_KEY_MAX,
  MAIN_BATCH_COPY,
  MAIN_BATCH_OFF_COPY,
  MAIN_BATCH_HOURS_MAX,
  MAIN_BATCH_HOURS_MIN,
  FLAKY_REPEAT_DEFAULT,
  FLAKY_REPEAT_MAX,
  FLAKY_REPEAT_MIN,
  MAX_TEST_RUNS_DEFAULT,
  MAX_TEST_RUNS_MAX,
  MAX_TEST_RUNS_MIN,
  MERGE_CHECK_MAX_CHARS,
  MERGE_CHECKS_MAX,
  type MergeSettings,
  PROJECT_PACKAGE_MANAGERS,
  PROJECT_TASK_RUNNERS,
  type ProjectProfile,
  type ProjectPackageManager,
  type ProjectTaskRunner,
  PRESET_KINDS,
  PRESET_MAX_CHARS,
  type PresetKind,
  RESET_TO_DEFAULT_COPY,
  type OrphanWorktree,
  SUITE_UNSANDBOXED_COPY,
  E2E_SCRIPTS_FOUND_COPY,
  REQUIRE_E2E_COPY,
  REQUIRE_E2E_HINT_COPY,
  USE_E2E_SCRIPT_COPY,
  WORKTREE_SETUP_COPY,
  WORKTREE_SETUP_HINT_COPY,
  SUITE_UNSANDBOXED_HINT_COPY,
  TEST_TIMEOUT_MIN_MAX,
  TEST_TIMEOUT_MIN_MIN,
  QUARANTINE_RELEASE_AFTER_MAX,
  QUARANTINE_RELEASE_AFTER_MIN,
  TEST_TURN_COPY,
  TEST_TURN_HINT_COPY,
  TEST_TURN_MODE_COPY,
  TEST_TURN_MODES,
  type TestSettings,
  type TestTurnMode,
  type AgentInfo,
  type BoardAgentSettings,
  DEFAULT_AGENT_COPY,
  REVIEW_AGENT_COPY,
  REVIEW_AGENT_HINT_COPY,
  REVIEW_AGENT_MODE_COPY,
  REVIEW_AGENT_MODES,
} from "@aftermath/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  actionErrorCopy,
  getBoardPresets,
  getMergeSettings,
  setBoardPresets,
  setMaxRunning,
  setMergeSettings,
  setPipelineSettings,
} from "@/data/board";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { CARD_KEY_COPY, cardKeyIssue, cardKeyRefusalCopy, normalizeCardKeyInput } from "./card-key-view";
import { ConfirmDialog } from "./confirm-dialog";
import { EnvironmentSettings } from "./environment-settings";
import { ShareBoardButton } from "./share/share-board-button";
import { Icon } from "@/components/ui/icon";

// The open signal lives in its own module (the environment dialog uses it without a cycle).
import { type OpenSignal, useOpenSignal } from "./open-signal";
export { type OpenSignal, useOpenSignal };

const STEP_CLASS =
  "flex size-6 items-center justify-center rounded text-text-muted hover:bg-surface-2 hover:text-text disabled:pointer-events-none disabled:opacity-40";

/** Which settings dialog the toolbar's menu asks to open, and how often it has (`OpenSignal`). */
export type BoardDialog = "share" | "tests" | "agents" | "environment" | "pipeline" | "merge" | "cardKey" | "folders" | "orphans";
export type BoardDialogSignals = Readonly<Partial<Record<BoardDialog, number>>>;

/**
 * The board's settings dialogs, mounted in the toolbar without buttons of their own: the `…` menu
 * opens each one through `signals` (UI 7). The max running stepper is in that menu itself.
 */
export function BoardSettingsDialogs({ projectId, signals }: { projectId: string; signals: BoardDialogSignals }) {
  return (
    <>
      <ShareBoardButton projectId={projectId} signal={signals.share ?? 0} />
      <TestSettingsButton projectId={projectId} signal={signals.tests ?? 0} />
      <AgentSettingsButton projectId={projectId} signal={signals.agents ?? 0} />
      <EnvironmentSettings projectId={projectId} signal={signals.environment ?? 0} />
      <PipelineSettingsButton projectId={projectId} signal={signals.pipeline ?? 0} />
      <MergeSettingsButton projectId={projectId} signal={signals.merge ?? 0} />
      <CardKeySettings projectId={projectId} signal={signals.cardKey ?? 0} />
      <AllowedFoldersButton projectId={projectId} signal={signals.folders ?? 0} />
      <OrphanWorktrees projectId={projectId} signal={signals.orphans ?? 0} />
    </>
  );
}

/** Agents allowed at once across every project. Lowering it never stops anything. */
export const changeMaxRunning = (projectId: string, next: number): Promise<unknown> | null =>
  next < MAX_RUNNING_MIN || next > MAX_RUNNING_MAX ? null : setMaxRunning(projectId, next);
export { MAX_RUNNING_MAX, MAX_RUNNING_MIN };

const TEST_COPY = {
  title: "Test (e2e) settings",
  intro:
    "A card moved into Test (e2e) has its agent write tests (unless the test-writing turn is skipped below), then Aftermath runs the project's e2e suite and decides.",
  e2eCommand: "E2E command",
  e2eCommandHint: "Commands that daemonize (start a background service and exit) are not stopped after the run.",
  projectFolder: "E2E project folder",
  projectFolderHint: "Relative to the card's worktree, for a monorepo package. Empty: the worktree root.",
  projectFolderPlaceholder: "apps/web",
  appStartCommand: "App start command",
  appStartHint: "Only when the e2e config does not start the app itself.",
  appUrl: "App URL",
  worktreeSetup: WORKTREE_SETUP_COPY,
  worktreeSetupHint: WORKTREE_SETUP_HINT_COPY,
  useSuggested: "Use suggested",
  appUrlPlaceholder: "http://127.0.0.1:3000",
  appBoth: "Set both the App start command and the App URL, or neither.",
  timeout: "Test run timeout (min)",
  timeoutHint: "Across every project.",
  testRuns: "Test runs at once",
  testRunsHint: "Across every project; saved at once. A suite takes no agent slot; a test-writing turn does.",
  fewerTestRuns: "Fewer test runs at once",
  moreTestRuns: "More test runs at once",
  timeoutRange: `The timeout must be ${TEST_TIMEOUT_MIN_MIN} to ${TEST_TIMEOUT_MIN_MAX} minutes.`,
  quarantineRelease: "Leave quarantine after (passes on main)",
  quarantineReleaseHint: "A quarantined flaky test is released after this many passes in a row on main (nightly run).",
  quarantineRange: `Leave quarantine after must be ${QUARANTINE_RELEASE_AFTER_MIN} to ${QUARANTINE_RELEASE_AFTER_MAX} passes.`,
  flakyRepeat: "Flaky test fix: run the test (times)",
  flakyRepeatHint: "A “Flaky: …” card runs its test this many times on its own, with no retry; the tests its change affects run once.",
  flakyRepeatRange: `A flaky test's fix must run it ${FLAKY_REPEAT_MIN} to ${FLAKY_REPEAT_MAX} times.`,
  mainBatchHours: "Whole suite on main at least every (hours)",
  mainBatchHoursHint: "While the test queue is busy. With no test run queued, it runs at once after a merge.",
  mainBatchRange: `The whole suite on main must run every ${MAIN_BATCH_HOURS_MIN} to ${MAIN_BATCH_HOURS_MAX} hours.`,
  found: "Found",
  missing: "No e2e config found. Set up e2e for this project, or set an E2E command.",
  e2eCommandSet: "No e2e config found; the E2E command runs the suite.",
  loadFailed: "Could not load the test settings.",
  save: "Save",
  cancel: "Cancel",
} as const;

const FIELD_CLASS = "h-8 font-mono text-[12px] md:text-[12px]";

type TestForm = {
  e2eCommand: string;
  projectFolder: string;
  appStartCommand: string;
  appUrl: string;
  timeoutMin: string;
  quarantineReleaseAfter: string;
  flakyRepeat: string;
  mainBatchHours: string;
  suiteUnsandboxed: boolean;
  testTurn: TestTurnMode;
  requireE2e: boolean;
  worktreeSetup: string;
};
type TestTextField = Exclude<keyof TestForm, "suiteUnsandboxed" | "testTurn" | "requireE2e">;

/** "Tests": the project's test settings (E2E command, App start command, App URL, Test run timeout). */
function TestSettingsButton({ projectId, signal }: { projectId: string; signal: OpenSignal }) {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState<TestSettings | null>(null);
  const [form, setForm] = useState<TestForm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** "Test runs at once" (`board.maxTestRuns`): null while it loads. */
  const [testRuns, setTestRuns] = useState<number | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setTestRuns(null);
    void call((c) => c.GetBoardSettings({})).then((r) => {
      if (live && r.ok) setTestRuns(r.value.maxTestRuns ?? MAX_TEST_RUNS_DEFAULT);
    });
    return () => {
      live = false;
    };
  }, [open]);

  const changeTestRuns = async (next: number): Promise<void> => {
    if (busy || next < MAX_TEST_RUNS_MIN || next > MAX_TEST_RUNS_MAX) return;
    setBusy(true);
    const r = await call((c) => c.SetBoardSettings({ maxTestRuns: next }));
    setBusy(false);
    if (!r.ok) {
      setError(actionErrorCopy(r.error));
      return;
    }
    setTestRuns(r.value.maxTestRuns ?? next);
  };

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
        quarantineReleaseAfter: String(r.value.quarantineReleaseAfter),
        flakyRepeat: String(r.value.flakyRepeat ?? FLAKY_REPEAT_DEFAULT),
        mainBatchHours: String(r.value.mainBatchHours),
        suiteUnsandboxed: r.value.suiteUnsandboxed,
        testTurn: r.value.testTurn,
        requireE2e: r.value.requireE2e ?? false,
        worktreeSetup: r.value.worktreeSetup,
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
    const quarantineReleaseAfter = Number.parseInt(form.quarantineReleaseAfter, 10);
    if (
      !Number.isInteger(quarantineReleaseAfter) ||
      quarantineReleaseAfter < QUARANTINE_RELEASE_AFTER_MIN ||
      quarantineReleaseAfter > QUARANTINE_RELEASE_AFTER_MAX
    ) {
      setError(TEST_COPY.quarantineRange);
      return;
    }
    const flakyRepeat = Number.parseInt(form.flakyRepeat, 10);
    if (!Number.isInteger(flakyRepeat) || flakyRepeat < FLAKY_REPEAT_MIN || flakyRepeat > FLAKY_REPEAT_MAX) {
      setError(TEST_COPY.flakyRepeatRange);
      return;
    }
    const mainBatchHours = Number.parseInt(form.mainBatchHours, 10);
    if (!Number.isInteger(mainBatchHours) || mainBatchHours < MAIN_BATCH_HOURS_MIN || mainBatchHours > MAIN_BATCH_HOURS_MAX) {
      setError(TEST_COPY.mainBatchRange);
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
        quarantineReleaseAfter,
        flakyRepeat,
        mainBatchHours,
        suiteUnsandboxed: form.suiteUnsandboxed,
        testTurn: form.testTurn,
        requireE2e: form.requireE2e,
        worktreeSetup: form.worktreeSetup,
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

  const field = (key: TestTextField, label: string, testId: string, hint?: string, placeholder?: string) => (
    <label className="flex flex-col gap-1">
      <span className="text-[12px] text-text">{label}</span>
      <Input
        data-testid={testId}
        className={FIELD_CLASS}
        value={form?.[key] ?? ""}
        placeholder={placeholder}
        inputMode={key === "timeoutMin" || key === "quarantineReleaseAfter" || key === "flakyRepeat" || key === "mainBatchHours" ? "numeric" : undefined}
        disabled={form === null || busy}
        onChange={(e) => setForm((f) => (f === null ? f : { ...f, [key]: e.target.value }))}
      />
      {hint === undefined ? null : <span className="text-[11px] text-text-muted">{hint}</span>}
    </label>
  );

  const show = () => {
    // Reopened: the last open's edits never show over the stored settings while they load.
    setForm(null);
    setSettings(null);
    setOpen(true);
  };
  useOpenSignal(signal, show);
  return (
    <>
      <Dialog open={open} onOpenChange={(next) => (next ? undefined : setOpen(false))}>
        <DialogContent data-testid="board-test-settings" className="max-h-[85vh] max-w-lg overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{TEST_COPY.title}</DialogTitle>
            <DialogDescription>{TEST_COPY.intro}</DialogDescription>
          </DialogHeader>
          {settings === null ? null : (
            <p data-testid="test-settings-detected" className="text-[12px] text-text-muted">
              {settings.detected !== null
                ? `${TEST_COPY.found} ${settings.detected}`
                : settings.e2eCommand !== ""
                  ? TEST_COPY.e2eCommandSet
                  : TEST_COPY.missing}
            </p>
          )}
          {/* AFT-563: the project's package.json e2e scripts; "Use" fills the E2E command and folder. */}
          {settings === null || (settings.scripts ?? []).length === 0 ? null : (
            <div data-testid="test-settings-scripts" className="flex flex-col gap-1">
              <span className="text-ui-sm text-text">{E2E_SCRIPTS_FOUND_COPY}</span>
              {(settings.scripts ?? []).map((s) => (
                <div key={`${s.folder}:${s.script}`} className="flex items-center gap-2">
                  <code className="flex-1 truncate font-mono text-ui-sm text-text-muted">
                    {s.folder === "" ? s.command : `${s.folder}: ${s.command}`}
                  </code>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid="test-settings-use-script"
                    disabled={form === null || busy}
                    onClick={() => setForm((f) => (f === null ? f : { ...f, e2eCommand: s.command, projectFolder: s.folder }))}
                  >
                    {USE_E2E_SCRIPT_COPY}
                  </Button>
                </div>
              ))}
            </div>
          )}
          <div className="flex flex-col gap-3">
            {field("e2eCommand", TEST_COPY.e2eCommand, "test-settings-e2e-command", TEST_COPY.e2eCommandHint, settings?.defaultCommand)}
            {field("projectFolder", TEST_COPY.projectFolder, "test-settings-project-folder", TEST_COPY.projectFolderHint, TEST_COPY.projectFolderPlaceholder)}
            {field("appStartCommand", TEST_COPY.appStartCommand, "test-settings-app-command", TEST_COPY.appStartHint)}
            {field("appUrl", TEST_COPY.appUrl, "test-settings-app-url", undefined, TEST_COPY.appUrlPlaceholder)}
            {field("worktreeSetup", TEST_COPY.worktreeSetup, "test-settings-worktree-setup", TEST_COPY.worktreeSetupHint, settings?.suggestedWorktreeSetup || undefined)}
            {form !== null && form.worktreeSetup.trim() === "" && (settings?.suggestedWorktreeSetup ?? "") !== "" ? (
              <button
                type="button"
                data-testid="test-settings-worktree-setup-suggested"
                disabled={busy}
                onClick={() => setForm((f) => (f === null ? f : { ...f, worktreeSetup: settings?.suggestedWorktreeSetup ?? "" }))}
                className="-mt-2 self-start text-ui-xs text-text-muted underline underline-offset-2 hover:text-text"
              >
                {`${TEST_COPY.useSuggested}: ${settings?.suggestedWorktreeSetup ?? ""}`}
              </button>
            ) : null}
            {field("timeoutMin", TEST_COPY.timeout, "test-settings-timeout", TEST_COPY.timeoutHint)}
            {field("quarantineReleaseAfter", TEST_COPY.quarantineRelease, "test-settings-quarantine-release", TEST_COPY.quarantineReleaseHint)}
            {field("flakyRepeat", TEST_COPY.flakyRepeat, "test-settings-flaky-repeat", TEST_COPY.flakyRepeatHint)}
            <div className="flex flex-col gap-1">
              <div role="group" aria-label={TEST_COPY.testRuns} className="flex items-center gap-1">
                <span className="flex-1 text-[12px] text-text">{TEST_COPY.testRuns}</span>
                <button
                  type="button"
                  data-testid="test-settings-test-runs-dec"
                  aria-label={TEST_COPY.fewerTestRuns}
                  disabled={testRuns === null || busy || testRuns <= MAX_TEST_RUNS_MIN}
                  onClick={() => testRuns !== null && void changeTestRuns(testRuns - 1)}
                  className={STEP_CLASS}
                >
                  <Icon name="minus" size="sm" aria-hidden="true" />
                </button>
                <span
                  data-testid="test-settings-test-runs"
                  aria-live="polite"
                  className="min-w-4 text-center text-[12px] text-text tabular-nums"
                >
                  {testRuns ?? ""}
                </span>
                <button
                  type="button"
                  data-testid="test-settings-test-runs-inc"
                  aria-label={TEST_COPY.moreTestRuns}
                  disabled={testRuns === null || busy || testRuns >= MAX_TEST_RUNS_MAX}
                  onClick={() => testRuns !== null && void changeTestRuns(testRuns + 1)}
                  className={STEP_CLASS}
                >
                  <Icon name="add" size="sm" aria-hidden="true" />
                </button>
              </div>
              <span className="text-[11px] text-text-muted">{TEST_COPY.testRunsHint}</span>
            </div>
            {/* 2026-12-13: the whole suite runs on main per batch of merges, never on a card; review
                2026-12-14: only with an enabled nightly task and the suite outside the sandbox. */}
            <p data-testid="test-settings-main-batch" className="text-ui-xs text-text-muted">
              {settings?.mainBatchOn === false ? MAIN_BATCH_OFF_COPY : MAIN_BATCH_COPY}
            </p>
            {field("mainBatchHours", TEST_COPY.mainBatchHours, "test-settings-main-batch-hours", TEST_COPY.mainBatchHoursHint)}
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                data-testid="test-settings-unsandboxed"
                className="size-6 shrink-0 accent-primary"
                checked={form?.suiteUnsandboxed ?? false}
                disabled={form === null || busy}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setForm((f) => (f === null ? f : { ...f, suiteUnsandboxed: checked }));
                }}
              />
              <span className="flex flex-col gap-0.5">
                <span className="text-[12px] text-text">{SUITE_UNSANDBOXED_COPY}</span>
                <span className="text-[11px] text-text-muted">{SUITE_UNSANDBOXED_HINT_COPY}</span>
              </span>
            </label>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                data-testid="test-settings-require-e2e"
                className="size-6 shrink-0 accent-primary"
                checked={form?.requireE2e ?? false}
                disabled={form === null || busy}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setForm((f) => (f === null ? f : { ...f, requireE2e: checked }));
                }}
              />
              <span className="flex flex-col gap-0.5">
                <span className="text-ui-sm text-text">{REQUIRE_E2E_COPY}</span>
                <span className="text-ui-xs text-text-muted">{REQUIRE_E2E_HINT_COPY}</span>
              </span>
            </label>
            <fieldset data-testid="test-settings-test-turn" className="flex flex-col gap-1">
              <legend className="mb-1 text-[12px] text-text">{TEST_TURN_COPY}</legend>
              {TEST_TURN_MODES.map((mode) => (
                <label key={mode} className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="test-turn"
                    data-testid={`test-settings-test-turn-${mode}`}
                    className="size-6 shrink-0 accent-primary"
                    checked={(form?.testTurn ?? "auto") === mode}
                    disabled={form === null || busy}
                    onChange={() => setForm((f) => (f === null ? f : { ...f, testTurn: mode }))}
                  />
                  <span className="text-[12px] text-text">{TEST_TURN_MODE_COPY[mode]}</span>
                </label>
              ))}
              <span className="text-[11px] text-text-muted">{TEST_TURN_HINT_COPY}</span>
            </fieldset>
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
  title: "Agents on the board",
  intro:
    "Card runs and chats get board tools: an agent can make cards and move or edit any card of the project, to any column, Done included. Its moves into In progress or Test (e2e) start runs after the usual undo window.",
  manageHint: "Off: no agent gets the board tools.",
  depthHint: "Runs started by agents, one after another, before the owner must continue.",
  loadFailed: "Could not load the agent settings.",
  fewer: "Shallower chains",
  more: "Deeper chains",
  envTitle: "Extra environment for sandboxed agents (this project)",
  envHint: `Names of the app's environment variables this project's card and review agents also get, separated by commas or spaces (up to ${AGENT_ENV_ALLOW_MAX}). Their built-in list keeps only PATH, HOME, TMPDIR, the locale, USER, the proxy variables and a few of Aftermath's own, so tools may need some of: ${AGENT_ENV_ALLOW_SUGGESTIONS.join(", ")} (write each by its full name, e.g. XDG_CONFIG_HOME; no wildcards). Credentials such as ANTHROPIC_API_KEY stay removed whatever you list. Each turn reads this when it starts.`,
  envPlaceholder: "SHELL, TERM, NVM_DIR",
  envSave: "Save",
  envSaved: "Saved.",
  envLoadFailed: "Could not load the extra environment.",
  envTooMany: `At most ${AGENT_ENV_ALLOW_MAX} names.`,
} as const;

const envInvalidName = (name: string): string =>
  `"${name}" is not an environment variable name (letters, digits and _, not starting with a digit).`;

/**
 * "Agents": "Let agents manage cards" and "Agent-started run depth" (across every project; saved
 * at once), the project's card agent and reviewer (with more than one agent; saved at once), and
 * the project's extra environment for sandboxed agents (saved with its own button).
 */
function AgentSettingsButton({ projectId, signal }: { projectId: string; signal: OpenSignal }) {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState<BoardSettingsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The env field's text (null: loading or failed), its stored form, and its own message. */
  const [env, setEnv] = useState<string | null>(null);
  const [envStored, setEnvStored] = useState("");
  const [envNote, setEnvNote] = useState<{ readonly text: string; readonly alert: boolean } | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setEnv(null);
    setEnvNote(null);
    void call((c) => c.GetAgentEnvAllow({ projectId })).then((r) => {
      if (!live) return;
      if (!r.ok) {
        setEnvNote({ text: AGENT_COPY.envLoadFailed, alert: true });
        return;
      }
      const text = formatAgentEnvAllow(r.value.names);
      setEnvStored(text);
      setEnv(text);
    });
    return () => {
      live = false;
    };
  }, [open, projectId]);

  const saveEnv = async (): Promise<void> => {
    if (env === null) return;
    const issue = agentEnvAllowIssue(env);
    if (issue !== null) {
      setEnvNote({ text: issue.kind === "too-many" ? AGENT_COPY.envTooMany : envInvalidName(issue.name), alert: true });
      return;
    }
    setBusy(true);
    const r = await call((c) => c.SetAgentEnvAllow({ projectId, value: env }));
    setBusy(false);
    if (!r.ok) {
      setEnvNote({ text: actionErrorCopy(r.error), alert: true });
      return;
    }
    const text = formatAgentEnvAllow(r.value.names);
    setEnvStored(text);
    setEnv(text);
    setEnvNote({ text: AGENT_COPY.envSaved, alert: false });
  };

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

  /** Codex as a second agent: the project's card agent and reviewer (null: loading or failed). */
  const [agents, setAgents] = useState<ReadonlyArray<AgentInfo>>([]);
  const [boardAgents, setBoardAgents] = useState<BoardAgentSettings | null>(null);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setBoardAgents(null);
    void Promise.all([call((c) => c.GetAgents({})), call((c) => c.GetBoardAgents({ projectId }))]).then(([list, current]) => {
      if (!live) return;
      if (list.ok) setAgents(list.value);
      if (current.ok) setBoardAgents(current.value);
      else setError(AGENT_COPY.loadFailed);
    });
    return () => {
      live = false;
    };
  }, [open, projectId]);
  const saveAgents = async (patch: Partial<BoardAgentSettings>): Promise<void> => {
    setBusy(true);
    const r = await call((c) => c.SetBoardAgents({ projectId, ...patch }));
    setBusy(false);
    if (!r.ok) {
      setError(actionErrorCopy(r.error));
      return;
    }
    setError(null);
    setBoardAgents(r.value);
  };

  const show = () => setOpen(true);
  useOpenSignal(signal, show);
  return (
    <>
      <Dialog open={open} onOpenChange={(next) => (next ? undefined : setOpen(false))}>
        <DialogContent data-testid="board-agent-settings" className="max-h-[85vh] max-w-lg overflow-y-auto">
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
                  <Icon name="minus" size="sm" aria-hidden="true" />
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
                  <Icon name="add" size="sm" aria-hidden="true" />
                </button>
              </div>
              <span className="text-[11px] text-text-muted">{AGENT_COPY.depthHint}</span>
            </div>
            {agents.length > 1 ? (
              <>
                <fieldset data-testid="agent-settings-default-agent" className="flex flex-col gap-1">
                  <legend className="mb-1 text-ui-sm text-text">{DEFAULT_AGENT_COPY}</legend>
                  {agents.map((a) => (
                    <label key={a.id} className="flex items-center gap-2">
                      <input
                        type="radio"
                        name="default-agent"
                        data-testid={`agent-settings-default-agent-${a.id}`}
                        className="size-6 shrink-0 accent-primary"
                        checked={boardAgents?.defaultAgent === a.id}
                        disabled={boardAgents === null || busy}
                        onChange={() => void saveAgents({ defaultAgent: a.id })}
                      />
                      <span className="text-ui-sm text-text">{a.label}</span>
                    </label>
                  ))}
                </fieldset>
                <fieldset data-testid="agent-settings-review-agent" className="flex flex-col gap-1">
                  <legend className="mb-1 text-ui-sm text-text">{REVIEW_AGENT_COPY}</legend>
                  {REVIEW_AGENT_MODES.map((mode) => (
                    <label key={mode} className="flex items-center gap-2">
                      <input
                        type="radio"
                        name="review-agent"
                        data-testid={`agent-settings-review-agent-${mode}`}
                        className="size-6 shrink-0 accent-primary"
                        checked={boardAgents?.reviewAgent === mode}
                        disabled={boardAgents === null || busy}
                        onChange={() => void saveAgents({ reviewAgent: mode })}
                      />
                      <span className="text-ui-sm text-text">{REVIEW_AGENT_MODE_COPY[mode]}</span>
                    </label>
                  ))}
                  <span className="text-ui-xs text-text-muted">{REVIEW_AGENT_HINT_COPY}</span>
                </fieldset>
              </>
            ) : null}
            <div className="flex flex-col gap-1">
              <label htmlFor="agent-settings-env" className="text-[12px] text-text">
                {AGENT_COPY.envTitle}
              </label>
              <div className="flex items-center gap-2">
                <Input
                  id="agent-settings-env"
                  data-testid="agent-settings-env"
                  className={FIELD_CLASS}
                  value={env ?? ""}
                  placeholder={AGENT_COPY.envPlaceholder}
                  maxLength={AGENT_ENV_ALLOW_INPUT_MAX}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  disabled={env === null || busy}
                  onChange={(e) => {
                    setEnv(e.target.value);
                    setEnvNote(null);
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  data-testid="agent-settings-env-save"
                  disabled={env === null || busy || env.trim() === envStored}
                  onClick={() => void saveEnv()}
                >
                  {AGENT_COPY.envSave}
                </Button>
              </div>
              <span className="text-[11px] text-text-muted">{AGENT_COPY.envHint}</span>
              {envNote === null ? null : (
                <p
                  data-testid="agent-settings-env-note"
                  role={envNote.alert ? "alert" : "status"}
                  className={`text-[12px] ${envNote.alert ? "text-danger" : "text-text-muted"}`}
                >
                  {envNote.text}
                </p>
              )}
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

const PIPELINE_COPY = {
  title: "Pipeline",
  intro:
    "After an agent finishes, a review run reads the work. An approve moves the card into Test (e2e); requested changes or failing tests send it back to the agent, up to the automatic rounds.",
  roundsHint: "Automatic returns to In progress per card, until you act on it.",
  watchdogTitle: "Watchdog (minutes)",
  watchdogHint: "A card turn past these limits is stopped and retried once; a long-running tool call is never idle.",
  presetsTitle: "Presets",
  presetsHint: "Added to the system prompt of every run of that kind in this project.",
  loadFailed: "Could not load the pipeline settings.",
  fewer: "Fewer automatic rounds",
  more: "More automatic rounds",
  save: "Save",
  cancel: "Cancel",
} as const;

const PRESET_LABEL: Readonly<Record<PresetKind, string>> = {
  implement: "Implement preset",
  review: "Review preset",
  test: "Test preset",
};

/** C1 §4: the watchdog's limits, in the order shown. */
const WATCHDOG_FIELDS: ReadonlyArray<{ readonly key: keyof WatchdogLimits; readonly label: string }> = [
  { key: "idleMin", label: "No progress for" },
  { key: "implementMin", label: "Implement or fix turn" },
  { key: "reviewMin", label: "Review turn" },
  { key: "testMin", label: "Test-writing turn" },
  { key: "suiteIdleMin", label: "Test runner silent for" },
];
const sameLimits = (a: WatchdogLimits, b: WatchdogLimits): boolean =>
  WATCHDOG_FIELDS.every(({ key }) => a[key] === b[key]);

interface PipelineForm {
  readonly auto: boolean;
  /** `UPDATE_FROM_MAIN_COPY`. */
  readonly updateFromMain: boolean;
  readonly rounds: number;
  readonly watchdog: WatchdogLimits;
  readonly presets: Readonly<Record<PresetKind, string>>;
}

/** The text a preset's box starts with: what is stored, else the default (stored empty = default). */
const shownPreset = (presets: BoardPresets, kind: PresetKind): string =>
  presets[kind] === "" ? presets.defaults[kind] : presets[kind];

/**
 * "Pipeline": "Run the pipeline automatically", "Automatic rounds" and the three column presets
 * (Implement, Review, Test), saved together with Save. A preset box holds the default text when
 * nothing is stored; a box saved with the default's text stores nothing (it stays the default).
 */
function PipelineSettingsButton({ projectId, signal }: { projectId: string; signal: OpenSignal }) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<{ settings: BoardSettingsData; presets: BoardPresets } | null>(null);
  const [form, setForm] = useState<PipelineForm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    let live = true;
    void Promise.all([call((c) => c.GetBoardSettings({})), getBoardPresets(projectId)]).then(([s, presets]) => {
      if (!live) return;
      if (!s.ok || presets === null) {
        setError(PIPELINE_COPY.loadFailed);
        return;
      }
      setError(null);
      setLoaded({ settings: s.value, presets });
      setForm({
        auto: s.value.autoPipeline,
        updateFromMain: s.value.updateFromMain ?? UPDATE_FROM_MAIN_DEFAULT,
        rounds: s.value.autoRounds,
        watchdog: s.value.watchdog,
        presets: {
          implement: shownPreset(presets, "implement"),
          review: shownPreset(presets, "review"),
          test: shownPreset(presets, "test"),
        },
      });
    });
    return () => {
      live = false;
    };
  }, [open, projectId]);

  const save = async (): Promise<void> => {
    if (form === null || loaded === null) return;
    setBusy(true);
    setError(null);
    const settingsPatch: { autoPipeline?: boolean; updateFromMain?: boolean; autoRounds?: number; watchdog?: WatchdogLimits } = {};
    if (form.auto !== loaded.settings.autoPipeline) settingsPatch.autoPipeline = form.auto;
    if (form.updateFromMain !== (loaded.settings.updateFromMain ?? UPDATE_FROM_MAIN_DEFAULT)) {
      settingsPatch.updateFromMain = form.updateFromMain;
    }
    if (form.rounds !== loaded.settings.autoRounds) settingsPatch.autoRounds = form.rounds;
    if (!sameLimits(form.watchdog, loaded.settings.watchdog)) settingsPatch.watchdog = form.watchdog;
    if (Object.keys(settingsPatch).length > 0) {
      const r = await setPipelineSettings(settingsPatch);
      if (!r.ok) {
        setBusy(false);
        setError(r.error);
        return;
      }
      // Saved: a retry after a failed presets patch does not send these again.
      setLoaded({ ...loaded, settings: r.settings });
    }
    const presetPatch: { implement?: string; review?: string; test?: string } = {};
    for (const kind of PRESET_KINDS) {
      const draft = form.presets[kind].trim();
      if (draft === shownPreset(loaded.presets, kind).trim()) continue;
      presetPatch[kind] = draft === loaded.presets.defaults[kind].trim() ? "" : draft;
    }
    if (Object.keys(presetPatch).length > 0) {
      const r = await setBoardPresets(projectId, presetPatch);
      if (!r.ok) {
        setBusy(false);
        setError(r.error);
        return;
      }
    }
    setBusy(false);
    setOpen(false);
  };

  const setPreset = (kind: PresetKind, text: string): void =>
    setForm((f) => (f === null ? f : { ...f, presets: { ...f.presets, [kind]: text } }));
  const rounds = form?.rounds ?? null;

  const show = () => setOpen(true);
  useOpenSignal(signal, show);
  return (
    <>
      <Dialog open={open} onOpenChange={(next) => (next ? undefined : setOpen(false))}>
        <DialogContent data-testid="board-pipeline-settings" className="max-h-[85vh] max-w-lg overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{PIPELINE_COPY.title}</DialogTitle>
            <DialogDescription>{PIPELINE_COPY.intro}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2">
              <span id="pipeline-auto-label" className="flex-1 text-[12px] text-text">
                {AUTO_PIPELINE_COPY}
              </span>
              <button
                type="button"
                role="switch"
                data-testid="pipeline-auto"
                aria-checked={form?.auto ?? false}
                aria-labelledby="pipeline-auto-label"
                disabled={form === null || busy}
                onClick={() => setForm((f) => (f === null ? f : { ...f, auto: !f.auto }))}
                className="relative h-5 w-9 shrink-0 rounded-full bg-surface-2 transition-colors disabled:opacity-50 aria-checked:bg-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <span
                  aria-hidden="true"
                  className={`absolute top-0.5 left-0.5 size-4 rounded-full bg-background transition-transform ${form?.auto === true ? "translate-x-4" : ""}`}
                />
              </button>
            </div>
            <div className="flex items-center gap-2">
              <span id="pipeline-update-from-main-label" className="flex-1 text-[12px] text-text">
                {UPDATE_FROM_MAIN_COPY}
              </span>
              <button
                type="button"
                role="switch"
                data-testid="pipeline-update-from-main"
                aria-checked={form?.updateFromMain ?? false}
                aria-labelledby="pipeline-update-from-main-label"
                disabled={form === null || busy}
                onClick={() => setForm((f) => (f === null ? f : { ...f, updateFromMain: !f.updateFromMain }))}
                className="relative h-5 w-9 shrink-0 rounded-full bg-surface-2 transition-colors disabled:opacity-50 aria-checked:bg-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <span
                  aria-hidden="true"
                  className={`absolute top-0.5 left-0.5 size-4 rounded-full bg-background transition-transform ${form?.updateFromMain === true ? "translate-x-4" : ""}`}
                />
              </button>
            </div>
            <div className="flex flex-col gap-1">
              <div role="group" aria-label="Automatic rounds" className="flex items-center gap-1">
                <span className="flex-1 text-[12px] text-text">Automatic rounds</span>
                <button
                  type="button"
                  data-testid="pipeline-rounds-dec"
                  aria-label={PIPELINE_COPY.fewer}
                  disabled={rounds === null || busy || rounds <= AUTO_ROUNDS_MIN}
                  onClick={() => setForm((f) => (f === null ? f : { ...f, rounds: f.rounds - 1 }))}
                  className={STEP_CLASS}
                >
                  <Icon name="minus" size="sm" aria-hidden="true" />
                </button>
                <span data-testid="pipeline-rounds" aria-live="polite" className="min-w-4 text-center text-[12px] text-text tabular-nums">
                  {rounds ?? ""}
                </span>
                <button
                  type="button"
                  data-testid="pipeline-rounds-inc"
                  aria-label={PIPELINE_COPY.more}
                  disabled={rounds === null || busy || rounds >= AUTO_ROUNDS_MAX}
                  onClick={() => setForm((f) => (f === null ? f : { ...f, rounds: f.rounds + 1 }))}
                  className={STEP_CLASS}
                >
                  <Icon name="add" size="sm" aria-hidden="true" />
                </button>
              </div>
              <span className="text-[11px] text-text-muted">{PIPELINE_COPY.roundsHint}</span>
            </div>
            <div role="group" aria-label={PIPELINE_COPY.watchdogTitle} className="flex flex-col gap-1">
              <span className="text-[12px] font-medium text-text">{PIPELINE_COPY.watchdogTitle}</span>
              {WATCHDOG_FIELDS.map(({ key, label }) => (
                <div key={key} className="flex items-center gap-2">
                  <label htmlFor={`pipeline-watchdog-${key}`} className="flex-1 text-[12px] text-text">
                    {label}
                  </label>
                  <Input
                    id={`pipeline-watchdog-${key}`}
                    data-testid={`pipeline-watchdog-${key}`}
                    type="number"
                    inputMode="numeric"
                    min={WATCHDOG_MIN_MIN}
                    max={WATCHDOG_MIN_MAX}
                    step={1}
                    className="h-7 w-20 text-right text-[12px] tabular-nums md:text-[12px]"
                    value={form?.watchdog[key] ?? ""}
                    disabled={form === null || busy}
                    onChange={(e) => {
                      const n = Number.parseInt(e.target.value, 10);
                      if (!Number.isInteger(n)) return;
                      setForm((f) => (f === null ? f : { ...f, watchdog: { ...f.watchdog, [key]: n } }));
                    }}
                  />
                </div>
              ))}
              <span className="text-[11px] text-text-muted">{PIPELINE_COPY.watchdogHint}</span>
            </div>
            <div className="flex flex-col gap-3">
              <span className="text-[12px] font-medium text-text">{PIPELINE_COPY.presetsTitle}</span>
              <span className="-mt-2 text-[11px] text-text-muted">{PIPELINE_COPY.presetsHint}</span>
              {PRESET_KINDS.map((kind) => {
                const isDefault = loaded !== null && form !== null && form.presets[kind].trim() === loaded.presets.defaults[kind].trim();
                return (
                  <div key={kind} className="flex flex-col gap-1">
                    <div className="flex items-center gap-2">
                      <label htmlFor={`pipeline-preset-${kind}`} className="flex-1 text-[12px] text-text">
                        {PRESET_LABEL[kind]}
                      </label>
                      <button
                        type="button"
                        data-testid={`pipeline-preset-reset-${kind}`}
                        disabled={form === null || busy || isDefault}
                        onClick={() => loaded !== null && setPreset(kind, loaded.presets.defaults[kind])}
                        className="h-6 rounded px-1.5 text-[11px] text-text-muted hover:bg-surface-2 hover:text-text disabled:pointer-events-none disabled:opacity-40"
                      >
                        {RESET_TO_DEFAULT_COPY}
                      </button>
                    </div>
                    <Textarea
                      id={`pipeline-preset-${kind}`}
                      data-testid={`pipeline-preset-${kind}`}
                      className="max-h-48 min-h-20 overflow-auto font-mono text-[12px] md:text-[12px]"
                      value={form?.presets[kind] ?? ""}
                      placeholder={loaded?.presets.defaults[kind]}
                      maxLength={PRESET_MAX_CHARS}
                      disabled={form === null || busy}
                      onChange={(e) => setPreset(kind, e.target.value)}
                    />
                  </div>
                );
              })}
            </div>
          </div>
          {error === null ? null : (
            <p role="alert" className="text-[12px] text-danger">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
              {PIPELINE_COPY.cancel}
            </Button>
            <Button type="button" size="sm" data-testid="pipeline-save" disabled={form === null || busy} onClick={() => void save()}>
              {PIPELINE_COPY.save}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

const ORPHAN_COPY = {
  location: "Worktrees folder",
  locationHint: "Card and chat worktrees are made here, outside the project folder, so the project's own lint and tests never scan them.",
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
/**
 * AFT-584: where this project's card and chat worktrees are made (`project.worktreesDir`), outside
 * the project folder so its own lint and tests never scan them. Nothing from an older server.
 */
function WorktreesLocation({ projectId }: { projectId: string }) {
  const workspace = useWorkspace();
  const dir = workspace?.projects.find((e) => e.project.id === projectId)?.project.worktreesDir;
  if (dir === undefined) return null;
  return (
    <div data-testid="board-worktrees-location" className="flex flex-col gap-0.5">
      <span className="text-ui-sm text-text">{ORPHAN_COPY.location}</span>
      <code className="text-ui-sm break-all text-text-muted select-text">{dir}</code>
      <span className="text-ui-sm text-text-muted">{ORPHAN_COPY.locationHint}</span>
    </div>
  );
}

export function OrphanWorktrees({ projectId, signal }: { projectId: string; signal: OpenSignal }) {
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

  const show = () => {
    setNote(null);
    setOpen(true);
  };
  useOpenSignal(signal, show);
  return (
    <>
      <Dialog open={open && remove === null} onOpenChange={(next) => (next ? undefined : setOpen(false))}>
        <DialogContent data-testid="board-orphans" className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{ORPHAN_COPY.title}</DialogTitle>
            <DialogDescription>{ORPHAN_COPY.intro}</DialogDescription>
          </DialogHeader>
          <WorktreesLocation projectId={projectId} />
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
  title: "Allowed folders",
  intro: "Agents in this project write here without asking. Card worktrees and .aftermath/ always ask.",
  empty: 'No folders yet. Choose "Always allow this folder" on an approval to add one.',
  remove: "Remove",
  loadFailed: "Could not load the allowed folders.",
} as const;

/** The board settings' "Folders" list (`board-allowed-folders`): the folders remembered for the project, each removable. */
export function AllowedFoldersButton({ projectId, signal }: { projectId: string; signal: OpenSignal }) {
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

  const show = () => {
    setRows(null);
    setError(null);
    setOpen(true);
  };
  useOpenSignal(signal, show);
  return (
    <>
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
          ) : null}
          {rows === null ? null : rows.length === 0 ? (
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

/**
 * Card keys: "Card key…", the project's key (`project.cardKey`, "AFT"), typed in upper case and
 * saved with `SetProjectKey` (owner only). The cards keep their numbers.
 */
function CardKeySettings({ projectId, signal }: { projectId: string; signal: OpenSignal }) {
  const workspace = useWorkspace();
  const stored = workspace?.projects.find((e) => e.project.id === projectId)?.project.cardKey ?? "";
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState("");
  const [saved, setSaved] = useState("");
  const [note, setNote] = useState<{ readonly text: string; readonly alert: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async (): Promise<void> => {
    const issue = cardKeyIssue(key);
    if (issue !== null) {
      setNote({ text: issue, alert: true });
      return;
    }
    setBusy(true);
    const r = await call((c) => c.SetProjectKey({ projectId, key }));
    setBusy(false);
    if (!r.ok) {
      setNote({ text: cardKeyRefusalCopy(r.error) ?? actionErrorCopy(r.error), alert: true });
      return;
    }
    const next = r.value.cardKey ?? key;
    setSaved(next);
    setKey(next);
    setNote({ text: CARD_KEY_COPY.saved, alert: false });
  };

  const show = () => {
    setKey(stored);
    setSaved(stored);
    setNote(null);
    setOpen(true);
  };
  useOpenSignal(signal, show);
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : setOpen(false))}>
      <DialogContent data-testid="board-card-key-settings" className="max-w-md">
        <DialogHeader>
          <DialogTitle>{CARD_KEY_COPY.title}</DialogTitle>
          <DialogDescription>{CARD_KEY_COPY.intro}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1">
          <label htmlFor="card-key-settings-key" className="text-ui-sm text-text">
            {CARD_KEY_COPY.label}
          </label>
          <Input
            id="card-key-settings-key"
            data-testid="card-key-settings-key"
            className={`${FIELD_CLASS} w-40 uppercase`}
            value={key}
            maxLength={PROJECT_KEY_MAX}
            spellCheck={false}
            autoCapitalize="characters"
            autoCorrect="off"
            aria-invalid={note?.alert === true}
            disabled={busy}
            onChange={(e) => {
              setKey(normalizeCardKeyInput(e.target.value));
              setNote(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && key !== saved) void save();
            }}
          />
          {note === null ? null : (
            <p
              data-testid="card-key-settings-note"
              role={note.alert ? "alert" : "status"}
              className={`text-ui-sm ${note.alert ? "text-danger" : "text-text-muted"}`}
            >
              {note.text}
            </p>
          )}
        </div>
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
            {CARD_KEY_COPY.cancel}
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="card-key-settings-save"
            disabled={busy || key === saved}
            onClick={() => void save()}
          >
            {CARD_KEY_COPY.save}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

const MERGE_COPY = {
  title: "Merge queue",
  intro:
    "A card that reaches Done is merged into the branch it started from, one at a time, after the merged code passes these checks. The checks run sandboxed, in order, and stop at the first failure.",
  auto: "Merge cards in Done automatically",
  autoHint: "Off: cards stay in Done with a Merge button.",
  checks: "Merge checks",
  checksHint: `One command per line, cheapest first; "affected-unit-tests" runs the unit tests of the packages the card touched, "affected-e2e-tests" the e2e tests its change affects (scripts/board-e2e.mjs); "packaging-externals" builds the server and desktop and runs the packaging externals check (when the repository has scripts/check-packaging-externals.mjs). "npx vp test" and "vp run e2e" run as their affected form when it covers the change; otherwise as written. Empty: no checks. Dependencies are installed before the checks.`,
  tooMany: `At most ${MERGE_CHECKS_MAX} checks, each up to ${MERGE_CHECK_MAX_CHARS} characters.`,
  profile: "Project profile",
  profileHint:
    "What this project uses, detected from its checkout. The default merge checks and the dependency install follow it; save, then Reset to default to take its checks.",
  profileEdited: "Edited",
  profileDetected: "Detected",
  useDetected: "Use detected",
  packageManager: "Package manager",
  /** AFT-576: the pinned manager the board installs with. */
  pinnedManager: (spec: string, source: string, runner: "corepack" | "path" | "unavailable") =>
    runner === "corepack"
      ? `Installs run ${spec} through corepack (from package.json ${source}).`
      : runner === "path"
        ? `Installs run ${spec} from PATH (from package.json ${source}; corepack is not installed).`
        : `The project asks for ${spec} (package.json ${source}), but corepack is not installed and the PATH has another version: installs fail until it is.`,
  unpinnedManager: "No packageManager field: installs run the package manager on PATH.",
  taskRunner: "Task runner",
  workspaces: "Workspaces (monorepo)",
  scripts: "Root scripts",
  workspaceScripts: "Workspace scripts",
  scriptsHint: "Comma-separated: typecheck, test, lint, build, e2e…",
  loadFailed: "Could not load the merge settings.",
  save: "Save",
  cancel: "Cancel",
} as const;

const checksText = (checks: readonly string[]): string => checks.join("\n");
const TASK_RUNNER_COPY: Record<ProjectTaskRunner, string> = { none: "None", turbo: "Turborepo", nx: "Nx", vp: "Vite+ (vp)" };
const namesText = (names: readonly string[]): string => names.join(", ");
const namesOf = (text: string): string[] =>
  text
    .split(",")
    .map((n) => n.trim())
    .filter((n) => n !== "");
const sameProfile = (a: ProjectProfile, b: ProjectProfile): boolean =>
  a.packageManager === b.packageManager &&
  a.taskRunner === b.taskRunner &&
  a.workspaces === b.workspaces &&
  namesText(a.scripts) === namesText(b.scripts) &&
  namesText(a.workspaceScripts) === namesText(b.workspaceScripts);
const checksOf = (text: string): string[] =>
  text
    .split("\n")
    .map((c) => c.trim())
    .filter((c) => c !== "");

/** "Merge": the project's merge queue settings (`merge.auto`, `merge.checks`); owner only. */
function MergeSettingsButton({ projectId, signal }: { projectId: string; signal: OpenSignal }) {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState<MergeSettings | null>(null);
  /** AFT-576: the package manager and version the board installs with. */
  const pinned = settings?.pinnedPackageManager ?? null;
  const [auto, setAuto] = useState(true);
  const [checks, setChecks] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // AFT-562: the project profile as edited here; the script lists as typed.
  const [profile, setProfile] = useState<ProjectProfile | null>(null);
  const [scripts, setScripts] = useState("");
  const [workspaceScripts, setWorkspaceScripts] = useState("");
  /** "Use detected" pressed: the stored edit is forgotten on Save. */
  const [useDetected, setUseDetected] = useState(false);
  const showProfile = (p: ProjectProfile) => {
    setProfile(p);
    setScripts(namesText(p.scripts));
    setWorkspaceScripts(namesText(p.workspaceScripts));
  };

  useEffect(() => {
    if (!open) return;
    let live = true;
    void getMergeSettings(projectId).then((s) => {
      if (!live) return;
      if (s === null) {
        setError(MERGE_COPY.loadFailed);
        return;
      }
      setError(null);
      setSettings(s);
      setAuto(s.auto);
      setChecks(checksText(s.checks));
      showProfile(s.profile);
      setUseDetected(false);
    });
    return () => {
      live = false;
    };
  }, [open, projectId]);

  const save = async (): Promise<void> => {
    const list = checksOf(checks);
    if (list.length > MERGE_CHECKS_MAX || list.some((c) => c.length > MERGE_CHECK_MAX_CHARS)) {
      setError(MERGE_COPY.tooMany);
      return;
    }
    const edited: ProjectProfile | null =
      profile === null ? null : { ...profile, scripts: namesOf(scripts), workspaceScripts: namesOf(workspaceScripts) };
    // The profile is written only when it changed: an untouched detected one stays detected.
    const profilePatch =
      settings === null || edited === null
        ? {}
        : useDetected && sameProfile(edited, settings.detectedProfile)
          ? settings.profileEdited
            ? { profile: null }
            : {}
          : sameProfile(edited, settings.profile)
            ? {}
            : { profile: edited };
    setBusy(true);
    const r = await setMergeSettings(projectId, { auto, checks: list, ...profilePatch });
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setSettings(r.settings);
    setOpen(false);
  };

  const loading = settings === null || busy;
  const show = () => {
    setSettings(null);
    setError(null);
    setOpen(true);
  };
  useOpenSignal(signal, show);
  return (
    <>
      <Dialog open={open} onOpenChange={(next) => (next ? undefined : setOpen(false))}>
        <DialogContent data-testid="board-merge-settings" className="max-h-[85vh] max-w-lg overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{MERGE_COPY.title}</DialogTitle>
            <DialogDescription>{MERGE_COPY.intro}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                data-testid="merge-settings-auto"
                className="mt-0.5 size-4 accent-primary"
                checked={auto}
                disabled={loading}
                onChange={(e) => setAuto(e.target.checked)}
              />
              <span className="flex flex-col gap-0.5">
                <span className="text-[12px] text-text">{MERGE_COPY.auto}</span>
                <span className="text-[11px] text-text-muted">{MERGE_COPY.autoHint}</span>
              </span>
            </label>
            <label className="flex flex-col gap-1">
              <span className="flex items-center justify-between gap-2">
                <span className="text-[12px] text-text">{MERGE_COPY.checks}</span>
                <button
                  type="button"
                  data-testid="merge-settings-reset"
                  disabled={loading}
                  onClick={() => settings !== null && setChecks(checksText(settings.defaultChecks))}
                  className="text-[11px] text-text-muted hover:text-text disabled:opacity-50"
                >
                  {RESET_TO_DEFAULT_COPY}
                </button>
              </span>
              <Textarea
                data-testid="merge-settings-checks"
                value={checks}
                rows={4}
                disabled={loading}
                className="font-mono text-[12px] md:text-[12px]"
                onChange={(e) => setChecks(e.target.value)}
              />
              <span className="text-[11px] text-text-muted">{MERGE_COPY.checksHint}</span>
            </label>
            {profile === null ? null : (
              <fieldset data-testid="merge-settings-profile" className="flex flex-col gap-2">
                <span className="flex items-center justify-between gap-2">
                  <span className="text-ui-sm text-text">
                    {MERGE_COPY.profile}{" "}
                    <span data-testid="merge-settings-profile-source" className="text-ui-xs text-text-muted">
                      ({settings?.profileEdited === true && !useDetected ? MERGE_COPY.profileEdited : MERGE_COPY.profileDetected})
                    </span>
                  </span>
                  <button
                    type="button"
                    data-testid="merge-settings-profile-detected"
                    disabled={loading}
                    onClick={() => {
                      if (settings === null) return;
                      showProfile(settings.detectedProfile);
                      setUseDetected(true);
                    }}
                    className="text-ui-xs text-text-muted hover:text-text disabled:opacity-50"
                  >
                    {MERGE_COPY.useDetected}
                  </button>
                </span>
                <span className="text-ui-xs text-text-muted">{MERGE_COPY.profileHint}</span>
                <label className="flex items-center justify-between gap-2 text-ui-sm text-text">
                  {MERGE_COPY.packageManager}
                  <select
                    data-testid="merge-settings-package-manager"
                    value={profile.packageManager}
                    disabled={loading}
                    className="rounded border border-border bg-transparent px-1 py-0.5 text-ui-sm"
                    onChange={(e) => {
                      setUseDetected(false);
                      setProfile({ ...profile, packageManager: e.target.value as ProjectPackageManager });
                    }}
                  >
                    {PROJECT_PACKAGE_MANAGERS.map((pm) => (
                      <option key={pm} value={pm}>
                        {pm}
                      </option>
                    ))}
                  </select>
                </label>
                <span data-testid="merge-settings-pinned-manager" className="text-ui-xs text-text-muted">
                  {pinned == null
                    ? MERGE_COPY.unpinnedManager
                    : MERGE_COPY.pinnedManager(
                        `${pinned.name}@${pinned.version}`,
                        pinned.source === "packageManager" ? '"packageManager"' : '"devEngines.packageManager"',
                        pinned.runner,
                      )}
                </span>
                <label className="flex items-center justify-between gap-2 text-ui-sm text-text">
                  {MERGE_COPY.taskRunner}
                  <select
                    data-testid="merge-settings-task-runner"
                    value={profile.taskRunner}
                    disabled={loading}
                    className="rounded border border-border bg-transparent px-1 py-0.5 text-ui-sm"
                    onChange={(e) => {
                      setUseDetected(false);
                      setProfile({ ...profile, taskRunner: e.target.value as ProjectTaskRunner });
                    }}
                  >
                    {PROJECT_TASK_RUNNERS.map((runner) => (
                      <option key={runner} value={runner}>
                        {TASK_RUNNER_COPY[runner]}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex items-center gap-2 text-ui-sm text-text">
                  <input
                    type="checkbox"
                    data-testid="merge-settings-workspaces"
                    className="size-4 accent-primary"
                    checked={profile.workspaces}
                    disabled={loading}
                    onChange={(e) => {
                      setUseDetected(false);
                      setProfile({ ...profile, workspaces: e.target.checked });
                    }}
                  />
                  {MERGE_COPY.workspaces}
                </label>
                <label className="flex flex-col gap-1 text-ui-sm text-text">
                  {MERGE_COPY.scripts}
                  <Input
                    data-testid="merge-settings-scripts"
                    value={scripts}
                    disabled={loading}
                    className="font-mono text-ui-sm md:text-ui-sm"
                    onChange={(e) => {
                      setUseDetected(false);
                      setScripts(e.target.value);
                    }}
                  />
                </label>
                <label className="flex flex-col gap-1 text-ui-sm text-text">
                  {MERGE_COPY.workspaceScripts}
                  <Input
                    data-testid="merge-settings-workspace-scripts"
                    value={workspaceScripts}
                    disabled={loading}
                    className="font-mono text-ui-sm md:text-ui-sm"
                    onChange={(e) => {
                      setUseDetected(false);
                      setWorkspaceScripts(e.target.value);
                    }}
                  />
                  <span className="text-ui-xs text-text-muted">{MERGE_COPY.scriptsHint}</span>
                </label>
              </fieldset>
            )}
          </div>
          {error === null ? null : (
            <p role="alert" className="text-[12px] text-danger">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
              {MERGE_COPY.cancel}
            </Button>
            <Button type="button" size="sm" data-testid="merge-settings-save" disabled={loading} onClick={() => void save()}>
              {MERGE_COPY.save}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

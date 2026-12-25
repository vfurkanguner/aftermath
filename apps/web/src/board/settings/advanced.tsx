import {
  AGENT_ENV_ALLOW_INPUT_MAX,
  AGENT_ENV_ALLOW_MAX,
  AGENT_RUN_DEPTH_MAX,
  AGENT_RUN_DEPTH_MIN,
  type AgentInfo,
  agentEnvAllowIssue,
  agentDenyIssue,
  AGENT_DENY_INPUT_MAX,
  AGENT_DENY_MAX,
  formatAgentDenyRules,
  AUTO_PIPELINE_COPY,
  type BoardAgentSettings,
  type BoardPresets,
  type BoardRunSetup,
  DEFAULT_AGENT_COPY,
  E2E_SCRIPTS_FOUND_COPY,
  FLAKY_REPEAT_DEFAULT,
  FLAKY_REPEAT_MAX,
  FLAKY_REPEAT_MIN,
  formatAgentEnvAllow,
  LET_AGENTS_MANAGE_CARDS_COPY,
  MAIN_BATCH_COPY,
  MAIN_BATCH_HOURS_MAX,
  MAIN_BATCH_HOURS_MIN,
  MAIN_BATCH_OFF_COPY,
  MAX_TEST_RUNS_DEFAULT,
  MAX_TEST_RUNS_MAX,
  MAX_TEST_RUNS_MIN,
  MERGE_CHECK_MAX_CHARS,
  MERGE_CHECKS_MAX,
  type MergeSettings,
  PRESET_KINDS,
  PRESET_MAX_CHARS,
  type PresetKind,
  PROJECT_KEY_MAX,
  PROJECT_PACKAGE_MANAGERS,
  PROJECT_TASK_RUNNERS,
  type ProjectPackageManager,
  type ProjectProfile,
  type ProjectTaskRunner,
  QUARANTINE_RELEASE_AFTER_MAX,
  QUARANTINE_RELEASE_AFTER_MIN,
  REQUIRE_E2E_COPY,
  UNIT_TESTS_STAND_IN_COPY,
  UNIT_TESTS_STAND_IN_HINT_COPY,
  REVIEW_AGENT_COPY,
  REVIEW_AGENT_MODE_COPY,
  REVIEW_AGENT_MODES,
  SUITE_UNSANDBOXED_COPY,
  TEST_TIMEOUT_MIN_MAX,
  TEST_TIMEOUT_MIN_MIN,
  TEST_TURN_COPY,
  TEST_TURN_MODE_COPY,
  TEST_TURN_MODES,
  type TestSettings,
  type TestTurnMode,
  UPDATE_FROM_MAIN_DEFAULT,
  USE_E2E_SCRIPT_COPY,
  WATCHDOG_MIN_MAX,
  WATCHDOG_MIN_MIN,
  type WatchdogLimits,
  WORKTREE_SETUP_COPY,
  WORKTREE_FILES_COPY,
  WORKTREE_FILES_HINT_COPY,
  SERVICES_COPY,
  SERVICES_HINT_COPY,
} from "@aftermath/contracts";
import { type FocusEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Section } from "@/components/ui/section";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { actionErrorCopy, getBoardPresets, getMergeSettings, setBoardPresets, setMergeSettings } from "@/data/board";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { CARD_KEY_COPY, cardKeyIssue, cardKeyRefusalCopy, normalizeCardKeyInput } from "../card-key-view";
import { useBoardSettingsData } from "./board-settings-data";
import { EnvironmentGroup } from "./environment-group";
import { RunnerMachinesGroup } from "./runner-machines-group";
import { AllowedFoldersList, OrphanWorktreesList } from "./folder-lists";
import { AllowedHostsRows } from "./allowed-hosts";
import {
  BlockRow,
  CheckRadio,
  CheckSwitch,
  FieldError,
  HINT,
  MONO_FIELD,
  More,
  NATIVE_SELECT,
  QUIET_LINK,
  ResetLink,
  Row,
  SavedMark,
  Stepper,
  useCommitted,
  useOptimistic,
  useSerial,
  useSavedFlash,
} from "./rows";

/*
 * Advanced (UI v3 BoardSettingsSheetSlack): the technical groups, each short: Before merging,
 * Agents, Runner machines (AFT-627), Worktrees, Environment, Card key. Every row saves on its own (a switch, stepper,
 * select or pick at once; a field on blur or Enter) and the group says "Saved"; the rarely used
 * rows sit under each group's More. A group keeps the old dialog's testid (`board-merge-settings`,
 * `board-test-settings`, …) and `data-settings-group`, so a deep link scrolls to it.
 */

export function AdvancedPane({ projectId }: { projectId: string }) {
  return (
    <div className="flex flex-col gap-7">
      <MergeGroup projectId={projectId} />
      <AgentsGroup projectId={projectId} />
      <RunnerMachinesGroup projectId={projectId} />
      <WorktreesGroup projectId={projectId} />
      <EnvironmentGroup projectId={projectId} />
      <CardKeyGroup projectId={projectId} />
    </div>
  );
}

/** Tests, a page of its own in the sheet: how a card's end-to-end tests run. */
export function TestsPane({ projectId }: { projectId: string }) {
  return (
    <div className="flex flex-col gap-7">
      <TestsGroup projectId={projectId} />
    </div>
  );
}

/** A group's own error line (a save the server refused). */
function GroupError({ error }: { error: string | null }) {
  if (error === null) return null;
  return (
    <p role="alert" className="px-3.5 py-2.5 text-ui-sm text-danger">
      {error}
    </p>
  );
}

const intIn = (text: string, min: number, max: number): number | null => {
  const n = Number.parseInt(text.trim(), 10);
  return Number.isInteger(n) && String(n) === text.trim() && n >= min && n <= max ? n : null;
};

/** A short field saved on blur or Enter, with its refusal under the row. */
function CommittedField({
  label,
  hint,
  testId,
  stored,
  commit,
  placeholder,
  numeric = false,
  disabled = false,
  width = "w-64",
  maxLength,
  aside,
}: {
  label: ReactNode;
  hint?: ReactNode;
  testId: string;
  stored: string;
  commit: (draft: string) => Promise<string | null> | string | null;
  placeholder?: string;
  numeric?: boolean;
  disabled?: boolean;
  width?: string;
  maxLength?: number;
  aside?: ReactNode;
}) {
  const field = useCommitted(stored, commit);
  return (
    <Row
      label={label}
      hint={
        field.error !== null ? (
          <FieldError error={field.error} testId={`${testId}-error`} />
        ) : (
          hint
        )
      }
    >
      {aside}
      <Input
        data-testid={testId}
        aria-label={typeof label === "string" ? label : undefined}
        className={`${MONO_FIELD} ${width}`}
        placeholder={placeholder}
        inputMode={numeric ? "numeric" : undefined}
        maxLength={maxLength}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        disabled={disabled}
        {...field.props}
      />
    </Row>
  );
}

// ---------------------------------------------------------------- Before merging

const MERGE_COPY = {
  title: "Before merging",
  auto: "Merge automatically",
  autoHint: "Off: a Merge button on each card.",
  checks: "Checks",
  checksHint: "One command per line, cheapest first.",
  tooMany: `At most ${MERGE_CHECKS_MAX} checks, each up to ${MERGE_CHECK_MAX_CHARS} characters.`,
  profile: "Project",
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
  loadFailed: "Could not load the merge settings.",
} as const;

const checksText = (checks: readonly string[]): string => checks.join("\n");
const TASK_RUNNER_COPY: Record<ProjectTaskRunner, string> = { none: "None", turbo: "Turborepo", nx: "Nx", vp: "Vite+ (vp)" };
const namesText = (names: readonly string[]): string => names.join(", ");
const namesOf = (text: string): string[] =>
  text
    .split(",")
    .map((n) => n.trim())
    .filter((n) => n !== "");
const checksOf = (text: string): string[] =>
  text
    .split("\n")
    .map((c) => c.trim())
    .filter((c) => c !== "");

/** The project's merge queue settings (`merge.auto`, `merge.checks`, the profile); owner only. */
function MergeGroup({ projectId }: { projectId: string }) {
  const [settings, setSettings] = useState<MergeSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const saved = useSavedFlash();
  const serial = useSerial();
  const newest = useRef<MergeSettings | null>(null);
  newest.current = settings ?? newest.current;
  const pinned = settings?.pinnedPackageManager ?? null;

  useEffect(() => {
    let live = true;
    void getMergeSettings(projectId).then((s) => {
      if (!live) return;
      if (s === null) setError(MERGE_COPY.loadFailed);
      else setSettings(s);
    });
    return () => {
      live = false;
    };
  }, [projectId]);

  type MergePatch = { auto?: boolean; checks?: string[]; profile?: ProjectProfile | null };
  /** Saves the patch `make` builds from the newest stored settings, after any save still running. */
  const saveWith = (make: (current: MergeSettings) => MergePatch): Promise<string | null> =>
    serial(async () => {
      const current = newest.current;
      if (current === null) return null;
      setBusy(true);
      const r = await setMergeSettings(projectId, make(current));
      setBusy(false);
      if (!r.ok) return r.error;
      newest.current = r.settings;
      setSettings(r.settings);
      setError(null);
      saved.flash();
      return null;
    });
  const save = (patch: MergePatch): Promise<string | null> => saveWith(() => patch);
  const saveOrShow = async (patch: MergePatch): Promise<string | null> => {
    const refused = await save(patch);
    setError(refused);
    return refused;
  };

  const checks = useCommitted(
    settings === null ? "" : checksText(settings.checks),
    (text) => {
      const list = checksOf(text);
      if (list.length > MERGE_CHECKS_MAX || list.some((c) => c.length > MERGE_CHECK_MAX_CHARS)) return MERGE_COPY.tooMany;
      if (settings !== null && checksText(list) === checksText(settings.checks)) return null;
      return save({ checks: list });
    },
    { multiline: true },
  );
  const profile = settings?.profile ?? null;
  const editProfile = (patch: Partial<ProjectProfile>): Promise<string | null> =>
    profile === null ? Promise.resolve(null) : saveWith((current) => ({ profile: { ...current.profile, ...patch } }));
  // Busy saves are queued, so the controls stay live (a click right after a blur is not lost).
  const loading = settings === null;
  const isDefaultChecks = settings !== null && checksText(checksOf(checks.draft)) === checksText(settings.defaultChecks);

  return (
    <Section title={MERGE_COPY.title} data-testid="board-merge-settings" data-settings-group="merge" actions={<SavedMark shown={saved.shown} testId="merge-settings-saved" />}>
      <Row label={MERGE_COPY.auto} hint={MERGE_COPY.autoHint} labelId="merge-settings-auto-label">
        <CheckSwitch
          data-testid="merge-settings-auto"
          aria-labelledby="merge-settings-auto-label"
          checked={settings?.auto ?? true}
          disabled={loading}
          onChange={(auto) => saveOrShow({ auto })}
        />
      </Row>
      <BlockRow
        label={MERGE_COPY.checks}
        htmlFor="merge-settings-checks"
        hint={checks.error !== null ? <FieldError error={checks.error} testId="merge-settings-checks-error" /> : MERGE_COPY.checksHint}
        aside={
          settings === null || isDefaultChecks ? null : (
            <ResetLink testId="merge-settings-reset" disabled={loading} onReset={() => void saveOrShow({ checks: [...settings.defaultChecks] })} />
          )
        }
      >
        <Textarea id="merge-settings-checks" data-testid="merge-settings-checks" rows={3} disabled={settings === null} className="min-h-0 font-mono text-ui-sm md:text-ui-sm" {...checks.props} />
      </BlockRow>
      <More testId="merge-settings-more" label="Project profile">
        {profile === null || settings === null ? null : (
          <fieldset data-testid="merge-settings-profile" className="flex flex-col">
            <Row
              label={
                <>
                  {MERGE_COPY.profile}{" "}
                  <span data-testid="merge-settings-profile-source" className="text-ui-sm text-text-muted">
                    ({settings.profileEdited ? MERGE_COPY.profileEdited : MERGE_COPY.profileDetected})
                  </span>
                </>
              }
            >
              {settings.profileEdited ? (
                <button type="button" data-testid="merge-settings-profile-detected" disabled={loading} onClick={() => void saveOrShow({ profile: null })} className={QUIET_LINK}>
                  {MERGE_COPY.useDetected}
                </button>
              ) : null}
            </Row>
            <Row
              label={MERGE_COPY.packageManager}
              hint={
                <span data-testid="merge-settings-pinned-manager">
                  {pinned == null
                    ? MERGE_COPY.unpinnedManager
                    : MERGE_COPY.pinnedManager(
                        `${pinned.name}@${pinned.version}`,
                        pinned.source === "packageManager" ? '"packageManager"' : '"devEngines.packageManager"',
                        pinned.runner,
                      )}
                </span>
              }
            >
              <select
                data-testid="merge-settings-package-manager"
                aria-label={MERGE_COPY.packageManager}
                value={profile.packageManager}
                disabled={loading}
                className={NATIVE_SELECT}
                onChange={(e) => void editProfile({ packageManager: e.target.value as ProjectPackageManager }).then(setError)}
              >
                {PROJECT_PACKAGE_MANAGERS.map((pm) => (
                  <option key={pm} value={pm}>
                    {pm}
                  </option>
                ))}
              </select>
            </Row>
            <Row label={MERGE_COPY.taskRunner}>
              <select
                data-testid="merge-settings-task-runner"
                aria-label={MERGE_COPY.taskRunner}
                value={profile.taskRunner}
                disabled={loading}
                className={NATIVE_SELECT}
                onChange={(e) => void editProfile({ taskRunner: e.target.value as ProjectTaskRunner }).then(setError)}
              >
                {PROJECT_TASK_RUNNERS.map((runner) => (
                  <option key={runner} value={runner}>
                    {TASK_RUNNER_COPY[runner]}
                  </option>
                ))}
              </select>
            </Row>
            <Row label={MERGE_COPY.workspaces} labelId="merge-settings-workspaces-label">
              <CheckSwitch
                data-testid="merge-settings-workspaces"
                aria-labelledby="merge-settings-workspaces-label"
                checked={profile.workspaces}
                disabled={loading}
                onChange={(workspaces) =>
                  editProfile({ workspaces }).then((r) => {
                    setError(r);
                    return r;
                  })
                }
              />
            </Row>
            <CommittedField
              label={MERGE_COPY.scripts}
              testId="merge-settings-scripts"
              stored={namesText(profile.scripts)}
              disabled={settings === null}
              commit={(text) => (namesText(namesOf(text)) === namesText(profile.scripts) ? null : editProfile({ scripts: namesOf(text) }))}
            />
            <CommittedField
              label={MERGE_COPY.workspaceScripts}
              testId="merge-settings-workspace-scripts"
              stored={namesText(profile.workspaceScripts)}
              disabled={settings === null}
              commit={(text) => (namesText(namesOf(text)) === namesText(profile.workspaceScripts) ? null : editProfile({ workspaceScripts: namesOf(text) }))}
            />
          </fieldset>
        )}
      </More>
      <GroupError error={error} />
    </Section>
  );
}

// ---------------------------------------------------------------- Tests

const TEST_COPY = {
  title: "Tests",
  e2eCommand: "E2E command",
  projectFolder: "E2E folder",
  projectFolderPlaceholder: "apps/web",
  appStartCommand: "App start command",
  appUrl: "App URL",
  appUrlPlaceholder: "http://127.0.0.1:3000",
  appBoth: "Set both the App start command and the App URL, or neither.",
  timeout: "Timeout (min)",
  testRuns: "Test runs at once (this Mac)",
  fewerTestRuns: "Fewer test runs at once",
  moreTestRuns: "More test runs at once",
  /** AFT-632: the machine's own default (one per 8 GB of memory), while the owner set none. */
  testRunsDefault: (n: number) => `This Mac's default for its memory: ${n}`,
  useTestRunsDefault: (n: number) => `Use default (${n})`,
  timeoutRange: `The timeout must be ${TEST_TIMEOUT_MIN_MIN} to ${TEST_TIMEOUT_MIN_MAX} minutes.`,
  quarantineRelease: "Leave quarantine after (passes on main)",
  quarantineRange: `Leave quarantine after must be ${QUARANTINE_RELEASE_AFTER_MIN} to ${QUARANTINE_RELEASE_AFTER_MAX} passes.`,
  flakyRepeat: "Flaky test fix runs the test (times)",
  flakyRepeatRange: `A flaky test's fix must run it ${FLAKY_REPEAT_MIN} to ${FLAKY_REPEAT_MAX} times.`,
  mainBatchHours: "Whole suite on main every (hours)",
  mainBatchRange: `The whole suite on main must run every ${MAIN_BATCH_HOURS_MIN} to ${MAIN_BATCH_HOURS_MAX} hours.`,
  requireHint: "On: cards wait in Test until e2e is set up.",
  unsandboxedHint: "Runs with your rights. For suites that cannot run sandboxed.",
  found: "Found",
  missing: "No e2e config found.",
  e2eCommandSet: "No e2e config found; this command runs the suite.",
  /** AFT-599: no command and no config, so Test runs the project's package.json e2e script (the placeholder). */
  scriptInUse: (folder: string) =>
    `No e2e config found; Test runs this package.json e2e script${folder === "" ? "" : ` in ${folder}`} unless you set a command.`,
  loadFailed: "Could not load the test settings.",
} as const;

type TestPatch = {
  readonly e2eCommand?: string;
  readonly projectFolder?: string;
  readonly appStartCommand?: string;
  readonly appUrl?: string;
  readonly timeoutMin?: number;
  readonly quarantineReleaseAfter?: number;
  readonly flakyRepeat?: number;
  readonly mainBatchHours?: number;
  readonly suiteUnsandboxed?: boolean;
  readonly testTurn?: TestTurnMode;
  readonly requireE2e?: boolean;
  readonly unitTestsStandIn?: boolean;
  readonly worktreeSetup?: string;
  /** AFT-596: one gitignored path per line. */
  readonly worktreeFiles?: string;
  /** AFT-596: one service per line. */
  readonly services?: string;
};

/** This project's test settings, saved field by field (`SetTestSettings` takes any subset). */
function useTestSettings(projectId: string) {
  const [settings, setSettings] = useState<TestSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void call((c) => c.GetTestSettings({ projectId })).then((r) => {
      if (!live) return;
      if (r.ok) setSettings(r.value);
      else setError(TEST_COPY.loadFailed);
    });
    return () => {
      live = false;
    };
  }, [projectId]);
  const serial = useSerial();
  const save = (patch: TestPatch): Promise<string | null> =>
    serial(async () => {
      setBusy(true);
      const r = await call((c) => c.SetTestSettings({ projectId, ...patch }));
      setBusy(false);
      if (!r.ok) return actionErrorCopy(r.error);
      setSettings(r.value);
      return null;
    });
  return { settings, error, setError, busy, save } as const;
}

/** The project's test settings (E2E command, app, timeouts, the test-writing turn). */
function TestsGroup({ projectId }: { projectId: string }) {
  const tests = useTestSettings(projectId);
  const { settings, busy } = tests;
  const saved = useSavedFlash();
  /**
   * "Test runs at once" (`board.maxTestRuns`, machine-wide): null while it loads. `own`: the
   * owner's stored value (null: the machine's default applies); `machine`: that default (AFT-632).
   */
  const [testRuns, setTestRunsState] = useState<{ readonly own: number | null; readonly machine: number } | null>(null);
  const setTestRuns = (b: { readonly maxTestRuns?: number; readonly machineTestRuns?: number }) => {
    const machine = b.machineTestRuns ?? MAX_TEST_RUNS_DEFAULT;
    setTestRunsState({ own: b.maxTestRuns ?? null, machine });
  };

  useEffect(() => {
    let live = true;
    void call((c) => c.GetBoardSettings({})).then((r) => {
      if (live && r.ok) setTestRuns(r.value);
    });
    return () => {
      live = false;
    };
  }, []);

  const save = async (patch: TestPatch): Promise<string | null> => {
    const refused = await tests.save(patch);
    if (refused === null) saved.flash();
    return refused;
  };
  const saveOrShow = async (patch: TestPatch): Promise<string | null> => {
    const refused = await save(patch);
    tests.setError(refused);
    return refused;
  };
  /** A number, or the machine's own default again (`resetMaxTestRuns`, AFT-632). */
  const changeTestRuns = async (next: number | "default"): Promise<void> => {
    if (next !== "default" && (next < MAX_TEST_RUNS_MIN || next > MAX_TEST_RUNS_MAX)) return;
    const r = await call((c) => c.SetBoardSettings(next === "default" ? { resetMaxTestRuns: true } : { maxTestRuns: next }));
    if (!r.ok) {
      tests.setError(actionErrorCopy(r.error));
      return;
    }
    setTestRuns(r.value);
    saved.flash();
  };
  const numeric = (key: "timeoutMin" | "flakyRepeat" | "quarantineReleaseAfter" | "mainBatchHours", min: number, max: number, range: string) => (text: string) => {
    const n = intIn(text, min, max);
    return n === null ? range : save({ [key]: n });
  };
  // Saves are queued: the controls stay live while one runs.
  const off = settings === null;
  const [turn, setTurn] = useOptimistic(settings?.testTurn ?? "auto");
  const detected =
    settings === null ? undefined : (
      <span data-testid="test-settings-detected">
        {settings.detected !== null
          ? `${TEST_COPY.found} ${settings.detected}`
          : settings.e2eCommand !== ""
            ? TEST_COPY.e2eCommandSet
            : settings.suiteScript !== undefined
              ? TEST_COPY.scriptInUse(settings.suiteScript.folder)
              : TEST_COPY.missing}
      </span>
    );

  return (
    <Section title={TEST_COPY.title} data-testid="board-test-settings" data-settings-group="tests" actions={<SavedMark shown={saved.shown} testId="test-settings-saved" />}>
      <CommittedField
        label={TEST_COPY.e2eCommand}
        hint={detected}
        testId="test-settings-e2e-command"
        stored={settings?.e2eCommand ?? ""}
        placeholder={settings?.defaultCommand}
        disabled={settings === null}
        commit={(e2eCommand) => save({ e2eCommand })}
      />
      {/* AFT-563: the project's package.json e2e scripts; "Use" sets the E2E command and folder. */}
      {settings === null || (settings.scripts ?? []).length === 0 ? null : (
        <div data-testid="test-settings-scripts" data-slot="setting-row" className="flex flex-col gap-1 px-3.5 py-2.5">
          <span className={HINT}>{E2E_SCRIPTS_FOUND_COPY}</span>
          {(settings.scripts ?? []).map((s) => (
            <div key={`${s.folder}:${s.script}`} className="flex items-center gap-2">
              <code className="flex-1 truncate font-mono text-ui-sm text-text-muted">{s.folder === "" ? s.command : `${s.folder}: ${s.command}`}</code>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                data-testid="test-settings-use-script"
                disabled={off}
                onClick={() => void saveOrShow({ e2eCommand: s.command, projectFolder: s.folder })}
              >
                {USE_E2E_SCRIPT_COPY}
              </Button>
            </div>
          ))}
        </div>
      )}
      <CommittedField
        label={TEST_COPY.projectFolder}
        testId="test-settings-project-folder"
        stored={settings?.projectFolder ?? ""}
        placeholder={TEST_COPY.projectFolderPlaceholder}
        disabled={settings === null}
        commit={(projectFolder) => save({ projectFolder })}
      />
      <AppFields settings={settings} disabled={settings === null} save={save} />
      <Row
        label={TEST_COPY.testRuns}
        hint={testRuns === null ? undefined : <span data-testid="test-settings-test-runs-default">{TEST_COPY.testRunsDefault(testRuns.machine)}</span>}
      >
        {testRuns === null || testRuns.own === null || testRuns.own === testRuns.machine ? null : (
          <Button type="button" size="xs" variant="ghost" data-testid="test-settings-test-runs-reset" onClick={() => void changeTestRuns("default")}>
            {TEST_COPY.useTestRunsDefault(testRuns.machine)}
          </Button>
        )}
        <Stepper
          testId="test-settings-test-runs"
          value={testRuns === null ? null : (testRuns.own ?? testRuns.machine)}
          min={MAX_TEST_RUNS_MIN}
          max={MAX_TEST_RUNS_MAX}
          fewer={TEST_COPY.fewerTestRuns}
          more={TEST_COPY.moreTestRuns}
          onChange={(n) => void changeTestRuns(n)}
        />
      </Row>
      <CommittedField
        label={TEST_COPY.timeout}
        testId="test-settings-timeout"
        stored={settings === null ? "" : String(settings.timeoutMin)}
        numeric
        width="w-20"
        disabled={settings === null}
        commit={numeric("timeoutMin", TEST_TIMEOUT_MIN_MIN, TEST_TIMEOUT_MIN_MAX, TEST_COPY.timeoutRange)}
      />
      <Row label={REQUIRE_E2E_COPY} hint={TEST_COPY.requireHint} labelId="test-settings-require-e2e-label">
        <CheckSwitch
          data-testid="test-settings-require-e2e"
          aria-labelledby="test-settings-require-e2e-label"
          checked={settings?.requireE2e ?? false}
          disabled={off}
          onChange={(requireE2e) => saveOrShow({ requireE2e })}
        />
      </Row>
      <Row label={UNIT_TESTS_STAND_IN_COPY} hint={UNIT_TESTS_STAND_IN_HINT_COPY} labelId="test-settings-unit-tests-stand-in-label">
        <CheckSwitch
          data-testid="test-settings-unit-tests-stand-in"
          aria-labelledby="test-settings-unit-tests-stand-in-label"
          checked={settings?.unitTestsStandIn ?? false}
          disabled={off}
          onChange={(unitTestsStandIn) => saveOrShow({ unitTestsStandIn })}
        />
      </Row>
      <Row label={SUITE_UNSANDBOXED_COPY} hint={TEST_COPY.unsandboxedHint} labelId="test-settings-unsandboxed-label">
        <CheckSwitch
          data-testid="test-settings-unsandboxed"
          aria-labelledby="test-settings-unsandboxed-label"
          checked={settings?.suiteUnsandboxed ?? false}
          disabled={off}
          onChange={(suiteUnsandboxed) => saveOrShow({ suiteUnsandboxed })}
        />
      </Row>
      <fieldset data-testid="test-settings-test-turn" data-slot="setting-row" className="flex flex-col gap-1 px-3.5 py-2.5">
        <legend className="float-left mb-1 text-ui-base text-text">{TEST_TURN_COPY}</legend>
        {TEST_TURN_MODES.map((mode) => (
          <label key={mode} className="clear-left flex cursor-pointer items-center gap-1.5">
            <CheckRadio
              name="test-turn"
              data-testid={`test-settings-test-turn-${mode}`}
              checked={turn === mode}
              disabled={settings === null}
              onChange={() => {
                setTurn(mode);
                void saveOrShow({ testTurn: mode }).then((r) => r !== null && setTurn(settings?.testTurn ?? "auto"));
              }}
            />
            <span className="text-ui-sm text-text">{TEST_TURN_MODE_COPY[mode]}</span>
          </label>
        ))}
      </fieldset>
      <More testId="test-settings-more">
        <CommittedField
          label={TEST_COPY.flakyRepeat}
          testId="test-settings-flaky-repeat"
          stored={settings === null ? "" : String(settings.flakyRepeat ?? FLAKY_REPEAT_DEFAULT)}
          numeric
          width="w-20"
          disabled={settings === null}
          commit={numeric("flakyRepeat", FLAKY_REPEAT_MIN, FLAKY_REPEAT_MAX, TEST_COPY.flakyRepeatRange)}
        />
        <CommittedField
          label={TEST_COPY.quarantineRelease}
          testId="test-settings-quarantine-release"
          stored={settings === null ? "" : String(settings.quarantineReleaseAfter)}
          numeric
          width="w-20"
          disabled={settings === null}
          commit={numeric("quarantineReleaseAfter", QUARANTINE_RELEASE_AFTER_MIN, QUARANTINE_RELEASE_AFTER_MAX, TEST_COPY.quarantineRange)}
        />
        {/* 2026-12-13: the whole suite runs on main per batch of merges, never on a card; review
            2026-12-14: only with an enabled nightly task and the suite outside the sandbox. */}
        <CommittedField
          label={TEST_COPY.mainBatchHours}
          hint={<span data-testid="test-settings-main-batch">{settings?.mainBatchOn === false ? MAIN_BATCH_OFF_COPY : MAIN_BATCH_COPY}</span>}
          testId="test-settings-main-batch-hours"
          stored={settings === null ? "" : String(settings.mainBatchHours)}
          numeric
          width="w-20"
          disabled={settings === null}
          commit={numeric("mainBatchHours", MAIN_BATCH_HOURS_MIN, MAIN_BATCH_HOURS_MAX, TEST_COPY.mainBatchRange)}
        />
      </More>
      <GroupError error={tests.error} />
    </Section>
  );
}

/**
 * App start command and App URL: set together or not at all (the server checks them together), so
 * they save once both are filled (or both cleared), when the focus leaves the pair.
 */
function AppFields({ settings, disabled, save }: { settings: TestSettings | null; disabled: boolean; save: (patch: TestPatch) => Promise<string | null> }) {
  const storedCommand = settings?.appStartCommand ?? "";
  const storedUrl = settings?.appUrl ?? "";
  const [command, setCommand] = useState(storedCommand);
  const [url, setUrl] = useState(storedUrl);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setCommand(storedCommand), [storedCommand]);
  useEffect(() => setUrl(storedUrl), [storedUrl]);
  const pair = useRef<HTMLDivElement>(null);
  // The sheet closed with a valid pair still in the fields: save it.
  const latest = useRef({ command, url, storedCommand, storedUrl, save });
  latest.current = { command, url, storedCommand, storedUrl, save };
  useEffect(
    () => () => {
      const l = latest.current;
      if ((l.command === l.storedCommand && l.url === l.storedUrl) || (l.command.trim() === "") !== (l.url.trim() === "")) return;
      void l.save({ appStartCommand: l.command, appUrl: l.url });
    },
    [],
  );
  const commit = async (): Promise<void> => {
    if (command === storedCommand && url === storedUrl) return setError(null);
    if ((command.trim() === "") !== (url.trim() === "")) return setError(TEST_COPY.appBoth);
    setError(await save({ appStartCommand: command, appUrl: url }));
  };
  const onBlur = (e: FocusEvent<HTMLDivElement>): void => {
    if (e.relatedTarget instanceof Node && pair.current?.contains(e.relatedTarget)) return;
    void commit();
  };
  const field = (testId: string, label: string, value: string, set: (v: string) => void, placeholder?: string) => (
    <Row label={label}>
      <Input
        data-testid={testId}
        aria-label={label}
        className={`${MONO_FIELD} w-64`}
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        disabled={disabled}
        aria-invalid={error !== null}
        onChange={(e) => {
          set(e.target.value);
          setError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") void commit();
        }}
      />
    </Row>
  );
  return (
    <div ref={pair} onBlur={onBlur} className="contents">
      {field("test-settings-app-command", TEST_COPY.appStartCommand, command, setCommand)}
      {field("test-settings-app-url", TEST_COPY.appUrl, url, setUrl, TEST_COPY.appUrlPlaceholder)}
      {error === null ? null : (
        <div data-slot="setting-row" className="px-3.5 py-2">
          <FieldError error={error} testId="test-settings-app-error" />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Agents

const AGENT_COPY = {
  title: "Agents",
  depth: "Runs agents can start in a row",
  fewer: "Shallower chains",
  more: "Deeper chains",
  watchdog: "Stop a stuck turn after (minutes)",
  watchdogRange: `Between ${WATCHDOG_MIN_MIN} and ${WATCHDOG_MIN_MAX} minutes.`,
  presets: "Default prompt",
  env: "Extra environment variables",
  envHint: "Names agents also get, comma-separated. API keys never pass.",
  envPlaceholder: "SHELL, TERM, NVM_DIR",
  envTooMany: `At most ${AGENT_ENV_ALLOW_MAX} names.`,
  deny: "Deny rules",
  denyHint: "One rule per line, on every agent turn, on top of the built-in ones (discarding work, force pushes, gh pr merge, .env* files — including .env.example or a .env/ dir; seatbelt .env* blocking applies to Claude on macOS).",
  denyPlaceholder: "Bash(npm publish *)\nRead(secrets/**)",
  denyTooMany: `At most ${AGENT_DENY_MAX} rules.`,
  loadFailed: "Could not load the agent settings.",
} as const;

const denyInvalidRule = (rule: string): string => `"${rule}" is not a rule: a tool name, optionally with (specifier), such as Bash(npm publish *).`;

const BOARD_RUN_COPY = {
  title: "What board runs load",
  hint: "Card runs (implement, fix, review, test) load this project's settings, CLAUDE.md and skills, and only the plugins ticked here (from the board's default account). From your own settings they keep the model, thinking, auth helpers, permission rules and sandbox deny lists — not your plugins, hooks, skills, CLAUDE.md or settings env (configure provider/gateway env in Settings › Agent account or Extra environment variables). Your threads keep your whole setup.",
  notInstalled: "not installed on this account, so not loaded",
  none: "No plugins installed.",
  hooks: "has hooks",
  inChats: "on in your threads",
  userHooks: (events: ReadonlyArray<string>) => `Your own hooks (${events.join(", ")}) never run in board runs.`,
  loadFailed: "Could not load the plugins.",
} as const;

/** AFT-612: which of the owner's installed plugins this project's board runs load (default none). */
function BoardRunPluginsList({ projectId }: { projectId: string }) {
  const [setup, setSetup] = useState<BoardRunSetup | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void call((c) => c.GetBoardRunSetup({ projectId })).then((r) => {
      if (!live) return;
      if (r.ok) setSetup(r.value);
      else setError(BOARD_RUN_COPY.loadFailed);
    });
    return () => {
      live = false;
    };
  }, [projectId]);
  const toggle = async (key: string, on: boolean) => {
    if (setup === null) return;
    const keys = on ? [...setup.allowed, key] : setup.allowed.filter((k) => k !== key);
    setSetup({ ...setup, allowed: keys });
    const r = await call((c) => c.SetBoardRunPlugins({ projectId, keys }));
    if (r.ok) {
      setSetup(r.value);
      setError(null);
    } else {
      setSetup(setup);
      setError(actionErrorCopy(r.error));
    }
  };
  return (
    <div data-slot="setting-row" data-testid="board-run-plugins" className="flex flex-col gap-1.5 px-3.5 py-2.5">
      <span className="text-ui-base text-text">{BOARD_RUN_COPY.title}</span>
      <span className="text-ui-sm text-text-muted">{BOARD_RUN_COPY.hint}</span>
      {setup !== null && setup.installed.length === 0 ? <span className="text-ui-sm text-text-muted">{BOARD_RUN_COPY.none}</span> : null}
      {setup?.installed.map((p) => (
        <label key={p.key} className="flex items-center gap-2">
          <input
            type="checkbox"
            data-testid={`board-run-plugin-${p.key}`}
            className="size-4 shrink-0 accent-text"
            checked={setup.allowed.includes(p.key)}
            onChange={(e) => void toggle(p.key, e.target.checked)}
          />
          <span className="text-ui-sm text-text">{p.name}</span>
          <span className="text-ui-sm text-text-muted">
            {[p.key.slice(p.key.lastIndexOf("@") + 1), ...(p.hooks ? [BOARD_RUN_COPY.hooks] : []), ...(p.enabledForChats ? [BOARD_RUN_COPY.inChats] : [])].join(" · ")}
          </span>
        </label>
      ))}
      {setup?.notInstalled.map((key) => (
        <label key={key} className="flex items-center gap-2" data-testid="board-run-plugin-missing">
          <input type="checkbox" className="size-4 shrink-0 accent-text" checked onChange={() => void toggle(key, false)} />
          <span className="text-ui-sm text-text">{key}</span>
          <span className="text-ui-sm text-text-muted">{BOARD_RUN_COPY.notInstalled}</span>
        </label>
      ))}
      {setup !== null && setup.userHookEvents.length > 0 ? (
        <span data-testid="board-run-user-hooks" className="text-ui-sm text-text-muted">
          {BOARD_RUN_COPY.userHooks(setup.userHookEvents)}
        </span>
      ) : null}
      <FieldError error={error} />
    </div>
  );
}

const envInvalidName = (name: string): string => `"${name}" is not an environment variable name (letters, digits and _, not starting with a digit).`;

/** C1 §4: the watchdog's limits, in the order shown. */
const WATCHDOG_FIELDS: ReadonlyArray<{ readonly key: keyof WatchdogLimits; readonly label: string }> = [
  { key: "idleMin", label: "No progress for" },
  { key: "implementMin", label: "An implement or fix turn" },
  { key: "reviewMin", label: "A review turn" },
  { key: "testMin", label: "A test-writing turn" },
  { key: "suiteIdleMin", label: "Test runner silent for" },
];

const PRESET_LABEL: Readonly<Record<PresetKind, string>> = { implement: "Implement", review: "Review", test: "Test" };

/**
 * Who runs and how far: the pipeline running by itself, agents managing cards, the run depth, the
 * card agent and reviewer (with more than one agent); under More the watchdog, the default
 * prompts, the folders agents may write and the extra environment names.
 */
function AgentsGroup({ projectId }: { projectId: string }) {
  const data = useBoardSettingsData(projectId);
  const saved = useSavedFlash();
  const [error, setError] = useState<string | null>(null);
  const [agents, setAgents] = useState<ReadonlyArray<AgentInfo>>([]);
  const [boardAgents, setBoardAgents] = useState<BoardAgentSettings | null>(null);
  const [presets, setPresets] = useState<BoardPresets | null>(null);
  const [envStored, setEnvStored] = useState<string | null>(null);
  const [denyStored, setDenyStored] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void Promise.all([call((c) => c.GetAgents({})), call((c) => c.GetBoardAgents({ projectId }))]).then(([list, current]) => {
      if (!live) return;
      if (list.ok) setAgents(list.value);
      if (current.ok) setBoardAgents(current.value);
      else setError(AGENT_COPY.loadFailed);
    });
    void getBoardPresets(projectId).then((p) => live && setPresets(p));
    void call((c) => c.GetAgentEnvAllow({ projectId })).then((r) => {
      if (live && r.ok) setEnvStored(formatAgentEnvAllow(r.value.names));
    });
    void call((c) => c.GetAgentDenyRules({ projectId })).then((r) => {
      if (live && r.ok) setDenyStored(formatAgentDenyRules(r.value.rules));
    });
    return () => {
      live = false;
    };
  }, [projectId]);

  const save = async (patch: Parameters<typeof data.save>[0]): Promise<string | null> => {
    const refused = await data.save(patch);
    if (refused === null) saved.flash();
    return refused;
  };
  const saveAgents = async (patch: Partial<BoardAgentSettings>): Promise<string | null> => {
    const r = await call((c) => c.SetBoardAgents({ projectId, ...patch }));
    if (!r.ok) {
      const copy = actionErrorCopy(r.error);
      setError(copy);
      return copy;
    }
    setError(null);
    setBoardAgents(r.value);
    saved.flash();
    return null;
  };
  const savePreset = async (kind: PresetKind, text: string): Promise<string | null> => {
    if (presets === null) return null;
    const draft = text.trim();
    const stored = presets[kind] === "" ? presets.defaults[kind] : presets[kind];
    if (draft === stored.trim()) return null;
    const r = await setBoardPresets(projectId, { [kind]: draft === presets.defaults[kind].trim() ? "" : draft });
    if (!r.ok) return r.error;
    setPresets(r.presets);
    saved.flash();
    return null;
  };
  const saveEnv = async (text: string): Promise<string | null> => {
    const issue = agentEnvAllowIssue(text);
    if (issue !== null) return issue.kind === "too-many" ? AGENT_COPY.envTooMany : envInvalidName(issue.name);
    const r = await call((c) => c.SetAgentEnvAllow({ projectId, value: text }));
    if (!r.ok) return actionErrorCopy(r.error);
    setEnvStored(formatAgentEnvAllow(r.value.names));
    saved.flash();
    return null;
  };
  const saveDeny = async (text: string): Promise<string | null> => {
    const issue = agentDenyIssue(text);
    if (issue !== null) return issue.kind === "too-many" ? AGENT_COPY.denyTooMany : denyInvalidRule(issue.rule);
    const r = await call((c) => c.SetAgentDenyRules({ projectId, value: text }));
    if (!r.ok) return actionErrorCopy(r.error);
    setDenyStored(formatAgentDenyRules(r.value.rules));
    saved.flash();
    return null;
  };
  const saveWatchdog = (key: keyof WatchdogLimits) => (text: string) => {
    const n = intIn(text, WATCHDOG_MIN_MIN, WATCHDOG_MIN_MAX);
    if (n === null) return AGENT_COPY.watchdogRange;
    if (data.settings?.watchdog[key] === n) return null;
    // Built from the newest stored limits, after any save still running.
    return data.saveWith((current) => ({ watchdog: { ...current.watchdog, [key]: n } })).then((r) => {
      if (r === null) saved.flash();
      return r;
    });
  };

  const s = data.settings;
  // Saves are queued: the controls stay live while one runs.
  const off = s === null;
  const [auto, setAuto] = useOptimistic(s?.autoPipeline ?? false);
  const [defaultAgent, setDefaultAgent] = useOptimistic(boardAgents?.defaultAgent);
  const [reviewAgent, setReviewAgent] = useOptimistic(boardAgents?.reviewAgent);
  return (
    <Section title={AGENT_COPY.title} data-testid="board-agent-settings" data-settings-group="agents" actions={<SavedMark shown={saved.shown} testId="agent-settings-saved" />}>
      <Row label={AUTO_PIPELINE_COPY} labelId="pipeline-auto-label">
        {data.overridden("autoPipeline") ? <ResetLink testId="pipeline-auto-reset" disabled={off} onReset={() => void save({ reset: ["autoPipeline"] })} /> : null}
        <Switch data-testid="pipeline-auto" aria-labelledby="pipeline-auto-label" checked={auto} disabled={off} onCheckedChange={(autoPipeline) => {
            setAuto(autoPipeline);
            void save({ autoPipeline }).then((r) => r !== null && setAuto(s?.autoPipeline ?? false));
          }} />
      </Row>
      <Row label={LET_AGENTS_MANAGE_CARDS_COPY} labelId="agent-settings-manage-label">
        {data.overridden("agentsManageCards") ? <ResetLink testId="agent-settings-manage-reset" disabled={off} onReset={() => void save({ reset: ["agentsManageCards"] })} /> : null}
        <CheckSwitch
          data-testid="agent-settings-manage"
          aria-labelledby="agent-settings-manage-label"
          checked={s?.agentsManageCards ?? false}
          disabled={off}
          onChange={(agentsManageCards) => save({ agentsManageCards })}
        />
      </Row>
      <Row label={AGENT_COPY.depth}>
        {data.overridden("agentRunDepth") ? <ResetLink testId="agent-settings-depth-reset" disabled={off} onReset={() => void save({ reset: ["agentRunDepth"] })} /> : null}
        <Stepper
          testId="agent-settings-depth"
          value={s?.agentRunDepth ?? null}
          min={AGENT_RUN_DEPTH_MIN}
          max={AGENT_RUN_DEPTH_MAX}
          disabled={off}
          fewer={AGENT_COPY.fewer}
          more={AGENT_COPY.more}
          onChange={(agentRunDepth) => void save({ agentRunDepth })}
        />
      </Row>
      {agents.length > 1 ? (
        <>
          <fieldset data-testid="agent-settings-default-agent" data-slot="setting-row" className="flex min-h-12 items-center justify-between gap-3 px-3.5 py-2">
            <legend className="float-left text-ui-base text-text">{DEFAULT_AGENT_COPY}</legend>
            <span className="flex flex-wrap items-center justify-end gap-3">
              {agents.map((a) => (
                <label key={a.id} className="flex cursor-pointer items-center gap-1">
                  <CheckRadio
                    name="default-agent"
                    data-testid={`agent-settings-default-agent-${a.id}`}
                    checked={defaultAgent === a.id}
                    disabled={boardAgents === null}
                    onChange={() => {
                      setDefaultAgent(a.id);
                      void saveAgents({ defaultAgent: a.id }).then((r) => r !== null && setDefaultAgent(boardAgents?.defaultAgent));
                    }}
                  />
                  <span className="text-ui-sm text-text">{a.label}</span>
                </label>
              ))}
            </span>
          </fieldset>
          <fieldset data-testid="agent-settings-review-agent" data-slot="setting-row" className="flex flex-col gap-1 px-3.5 py-2.5">
            <legend className="float-left mb-1 text-ui-base text-text">{REVIEW_AGENT_COPY}</legend>
            {REVIEW_AGENT_MODES.map((mode) => (
              <label key={mode} className="clear-left flex cursor-pointer items-center gap-1.5">
                <CheckRadio
                  name="review-agent"
                  data-testid={`agent-settings-review-agent-${mode}`}
                  checked={reviewAgent === mode}
                  disabled={boardAgents === null}
                  onChange={() => {
                    setReviewAgent(mode);
                    void saveAgents({ reviewAgent: mode }).then((r) => r !== null && setReviewAgent(boardAgents?.reviewAgent));
                  }}
                />
                <span className="text-ui-sm text-text">{REVIEW_AGENT_MODE_COPY[mode]}</span>
              </label>
            ))}
          </fieldset>
        </>
      ) : null}
      <More testId="agent-settings-more" holds={["folders"]}>
        <div data-slot="setting-row" data-testid="pipeline-watchdog" className="flex flex-col gap-1.5 px-3.5 py-2.5">
          <span className="flex min-h-6 items-center justify-between gap-2">
            <span className="text-ui-base text-text">{AGENT_COPY.watchdog}</span>
            {data.overridden("watchdog") ? <ResetLink testId="pipeline-watchdog-reset" disabled={off} onReset={() => void save({ reset: ["watchdog"] })} /> : null}
          </span>
          {WATCHDOG_FIELDS.map(({ key, label }) => (
            <WatchdogField key={key} id={key} label={label} stored={s === null ? "" : String(s.watchdog[key])} disabled={s === null} commit={saveWatchdog(key)} />
          ))}
        </div>
        {PRESET_KINDS.map((kind) => (
          <PresetField key={kind} kind={kind} presets={presets} commit={(text) => savePreset(kind, text)} onReset={() => void savePreset(kind, presets?.defaults[kind] ?? "")} />
        ))}
        <AllowedFoldersList projectId={projectId} />
        <AllowedHostsRows projectId={projectId} />
        <BoardRunPluginsList projectId={projectId} />
        <CommittedField
          label={AGENT_COPY.env}
          hint={AGENT_COPY.envHint}
          testId="agent-settings-env"
          stored={envStored ?? ""}
          placeholder={AGENT_COPY.envPlaceholder}
          maxLength={AGENT_ENV_ALLOW_INPUT_MAX}
          disabled={envStored === null}
          commit={saveEnv}
        />
        <DenyRulesField stored={denyStored} commit={saveDeny} />
      </More>
      <GroupError error={error ?? data.error} />
    </Section>
  );
}

function WatchdogField({ id, label, stored, disabled, commit }: { id: string; label: string; stored: string; disabled: boolean; commit: (text: string) => Promise<string | null> | string | null }) {
  const field = useCommitted(stored, commit);
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center gap-2">
        <label htmlFor={`pipeline-watchdog-${id}`} className="flex-1 text-ui-sm text-text-muted">
          {label}
        </label>
        <Input
          id={`pipeline-watchdog-${id}`}
          data-testid={`pipeline-watchdog-${id}`}
          inputMode="numeric"
          className="h-7 w-20 text-right text-ui-sm tabular-nums md:text-ui-sm"
          disabled={disabled}
          {...field.props}
        />
      </div>
      <FieldError error={field.error} />
    </div>
  );
}

/** A default prompt (stored empty: the shipped default, shown in the box); Reset only when edited. */
/** AFT-611: the project's own deny rules, one per line, added to the built-in ones on every turn. */
function DenyRulesField({ stored, commit }: { stored: string | null; commit: (text: string) => Promise<string | null> }) {
  const field = useCommitted(stored ?? "", commit, { multiline: true });
  return (
    <BlockRow
      label={AGENT_COPY.deny}
      htmlFor="agent-settings-deny"
      hint={field.error === null ? AGENT_COPY.denyHint : <FieldError error={field.error} />}
    >
      <Textarea
        id="agent-settings-deny"
        data-testid="agent-settings-deny"
        className="max-h-32 min-h-16 overflow-auto font-mono text-ui-sm md:text-ui-sm"
        placeholder={AGENT_COPY.denyPlaceholder}
        maxLength={AGENT_DENY_INPUT_MAX}
        disabled={stored === null}
        {...field.props}
      />
    </BlockRow>
  );
}

function PresetField({ kind, presets, commit, onReset }: { kind: PresetKind; presets: BoardPresets | null; commit: (text: string) => Promise<string | null>; onReset: () => void }) {
  const shown = presets === null ? "" : presets[kind] === "" ? presets.defaults[kind] : presets[kind];
  const field = useCommitted(shown, commit, { multiline: true });
  return (
    <BlockRow
      label={`${AGENT_COPY.presets}: ${PRESET_LABEL[kind]}`}
      htmlFor={`pipeline-preset-${kind}`}
      hint={field.error === null ? undefined : <FieldError error={field.error} />}
      aside={presets === null || presets[kind] === "" ? null : <ResetLink testId={`pipeline-preset-reset-${kind}`} onReset={onReset} />}
    >
      <Textarea
        id={`pipeline-preset-${kind}`}
        data-testid={`pipeline-preset-${kind}`}
        className="max-h-32 min-h-16 overflow-auto font-mono text-ui-sm md:text-ui-sm"
        placeholder={presets?.defaults[kind]}
        maxLength={PRESET_MAX_CHARS}
        disabled={presets === null}
        {...field.props}
      />
    </BlockRow>
  );
}

// ---------------------------------------------------------------- Worktrees

const WORKTREES_COPY = {
  title: "Worktrees",
  location: "Worktrees folder",
  updateFromMain: "Update the branch from main when a card starts",
  useSuggested: "Use suggested",
} as const;

/**
 * AFT-584: where this project's card and chat worktrees are made (`project.worktreesDir`), the
 * branch updated from main at a card's start (this board's), the worktree setup command, and the
 * orphaned worktrees left by deleted cards.
 */
function WorktreesGroup({ projectId }: { projectId: string }) {
  const workspace = useWorkspace();
  const dir = workspace?.projects.find((e) => e.project.id === projectId)?.project.worktreesDir;
  const data = useBoardSettingsData(projectId);
  const tests = useTestSettings(projectId);
  const saved = useSavedFlash();
  const save = async (patch: Parameters<typeof data.save>[0]): Promise<string | null> => {
    const refused = await data.save(patch);
    if (refused === null) saved.flash();
    return refused;
  };
  const [updateFromMain, setUpdateFromMain] = useOptimistic(data.settings?.updateFromMain ?? UPDATE_FROM_MAIN_DEFAULT);
  const saveTests = async (patch: TestPatch): Promise<string | null> => {
    const refused = await tests.save(patch);
    if (refused === null) saved.flash();
    return refused;
  };
  const saveSetup = (worktreeSetup: string): Promise<string | null> => saveTests({ worktreeSetup });
  const suggested = tests.settings?.suggestedWorktreeSetup ?? "";
  const off = data.settings === null;
  return (
    <Section title={WORKTREES_COPY.title} data-testid="board-worktrees-settings" data-settings-group="worktrees" actions={<SavedMark shown={saved.shown} testId="worktrees-saved" />}>
      {dir === undefined ? null : (
        <div data-testid="board-worktrees-location">
          <Row label={WORKTREES_COPY.location} hint={<code title={dir} className="block max-w-160 truncate font-mono text-ui-xs select-text">{dir}</code>} />
        </div>
      )}
      <Row label={WORKTREES_COPY.updateFromMain} labelId="pipeline-update-from-main-label">
        {data.overridden("updateFromMain") ? <ResetLink testId="pipeline-update-from-main-reset" disabled={off} onReset={() => void save({ reset: ["updateFromMain"] })} /> : null}
        <Switch
          data-testid="pipeline-update-from-main"
          aria-labelledby="pipeline-update-from-main-label"
          checked={updateFromMain}
          disabled={off}
          onCheckedChange={(next) => {
            setUpdateFromMain(next);
            void save({ updateFromMain: next }).then((r) => r !== null && setUpdateFromMain(data.settings?.updateFromMain ?? UPDATE_FROM_MAIN_DEFAULT));
          }}
        />
      </Row>
      <CommittedField
        label={WORKTREE_SETUP_COPY}
        testId="test-settings-worktree-setup"
        stored={tests.settings?.worktreeSetup ?? ""}
        placeholder={suggested || undefined}
        disabled={tests.settings === null}
        commit={saveSetup}
        hint={
          tests.settings !== null && tests.settings.worktreeSetup.trim() === "" && suggested !== "" ? (
            <button
              type="button"
              data-testid="test-settings-worktree-setup-suggested"
              disabled={tests.busy}
              onClick={() => void saveSetup(suggested).then(tests.setError)}
              className="text-left underline underline-offset-2 hover:text-text"
            >
              {`${WORKTREES_COPY.useSuggested}: ${suggested}`}
            </button>
          ) : undefined
        }
      />
      {/* AFT-596: the gitignored files every card worktree gets, and the services checked before tests. */}
      <EnvListField
        id="test-settings-worktree-files"
        label={WORKTREE_FILES_COPY}
        hint={WORKTREE_FILES_HINT_COPY}
        stored={tests.settings?.worktreeFiles ?? ""}
        suggested={tests.settings?.suggestedWorktreeFiles ?? ""}
        disabled={tests.settings === null}
        commit={(worktreeFiles) => saveTests({ worktreeFiles })}
      />
      <EnvListField
        id="test-settings-services"
        label={SERVICES_COPY}
        hint={SERVICES_HINT_COPY}
        stored={tests.settings?.services ?? ""}
        suggested={tests.settings?.suggestedServices ?? ""}
        disabled={tests.settings === null}
        commit={(services) => saveTests({ services })}
      />
      <OrphanWorktreesList projectId={projectId} />
      <GroupError error={data.error ?? tests.error} />
    </Section>
  );
}

/**
 * AFT-596: a one-entry-per-line setting of the Worktrees group (worktree files, services), saved on
 * blur or Cmd+Enter; "Use suggested" saves what the project's files suggest while it is empty.
 */
function EnvListField({
  id,
  label,
  hint,
  stored,
  suggested,
  disabled,
  commit,
}: {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly stored: string;
  readonly suggested: string;
  readonly disabled: boolean;
  readonly commit: (text: string) => Promise<string | null>;
}) {
  const field = useCommitted(stored, (text) => (text.trim() === stored.trim() ? Promise.resolve(null) : commit(text.trim())), { multiline: true });
  return (
    <BlockRow
      label={label}
      htmlFor={id}
      hint={field.error === null ? hint : <FieldError error={field.error} />}
      aside={
        !disabled && stored.trim() === "" && suggested !== "" ? (
          <button
            type="button"
            data-testid={`${id}-suggested`}
            onClick={() => void commit(suggested)}
            className="min-h-6 text-ui-sm text-text-muted hover:text-text"
          >
            {WORKTREES_COPY.useSuggested}
          </button>
        ) : null
      }
    >
      <Textarea
        id={id}
        data-testid={id}
        rows={3}
        className="max-h-32 min-h-16 overflow-auto font-mono text-ui-sm md:text-ui-sm"
        placeholder={suggested || undefined}
        disabled={disabled}
        {...field.props}
      />
    </BlockRow>
  );
}

// ---------------------------------------------------------------- Card key

/**
 * Card keys: the project's key (`project.cardKey`, "AFT"), typed in upper case and saved with
 * `SetProjectKey` (owner only) on blur or Enter. The cards keep their numbers.
 */
function CardKeyGroup({ projectId }: { projectId: string }) {
  const workspace = useWorkspace();
  const stored = workspace?.projects.find((e) => e.project.id === projectId)?.project.cardKey ?? "";
  const saved = useSavedFlash();
  const [key, setKey] = useState(stored);
  const field = useCommitted(key, async (draft) => {
    const issue = cardKeyIssue(draft);
    if (issue !== null) return issue;
    const r = await call((c) => c.SetProjectKey({ projectId, key: draft }));
    if (!r.ok) return cardKeyRefusalCopy(r.error) ?? actionErrorCopy(r.error);
    setKey(r.value.cardKey ?? draft);
    saved.flash();
    return null;
  });
  useEffect(() => setKey(stored), [stored]);
  return (
    <Section title="Card key" data-testid="board-card-key-settings" data-settings-group="cardKey" actions={<SavedMark shown={saved.shown} testId="card-key-settings-saved" />}>
      <Row label={CARD_KEY_COPY.label} hint={field.error === null ? undefined : <FieldError error={field.error} testId="card-key-settings-note" />}>
        <Input
          id="card-key-settings-key"
          data-testid="card-key-settings-key"
          aria-label={CARD_KEY_COPY.label}
          className={`${MONO_FIELD} w-28 uppercase`}
          maxLength={PROJECT_KEY_MAX}
          spellCheck={false}
          autoCapitalize="characters"
          autoCorrect="off"
          {...field.props}
          onChange={(e) => field.props.onChange({ target: { value: normalizeCardKeyInput(e.target.value) } })}
        />
      </Row>
    </Section>
  );
}

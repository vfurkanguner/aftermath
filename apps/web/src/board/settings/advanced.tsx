import {
  AGENT_ENV_ALLOW_INPUT_MAX,
  AGENT_ENV_ALLOW_MAX,
  AGENT_ENV_ALLOW_SUGGESTIONS,
  AGENT_RUN_DEPTH_COPY,
  AGENT_RUN_DEPTH_MAX,
  AGENT_RUN_DEPTH_MIN,
  type AgentInfo,
  agentEnvAllowIssue,
  type BoardAgentSettings,
  type BoardSettings as BoardSettingsData,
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
  PROJECT_KEY_MAX,
  PROJECT_PACKAGE_MANAGERS,
  PROJECT_TASK_RUNNERS,
  type ProjectPackageManager,
  type ProjectProfile,
  type ProjectTaskRunner,
  QUARANTINE_RELEASE_AFTER_MAX,
  QUARANTINE_RELEASE_AFTER_MIN,
  REQUIRE_E2E_COPY,
  REQUIRE_E2E_HINT_COPY,
  RESET_TO_DEFAULT_COPY,
  REVIEW_AGENT_COPY,
  REVIEW_AGENT_HINT_COPY,
  REVIEW_AGENT_MODE_COPY,
  REVIEW_AGENT_MODES,
  SUITE_UNSANDBOXED_COPY,
  SUITE_UNSANDBOXED_HINT_COPY,
  TEST_TIMEOUT_MIN_MAX,
  TEST_TIMEOUT_MIN_MIN,
  TEST_TURN_COPY,
  TEST_TURN_HINT_COPY,
  TEST_TURN_MODE_COPY,
  TEST_TURN_MODES,
  type TestSettings,
  type TestTurnMode,
  USE_E2E_SCRIPT_COPY,
  WORKTREE_SETUP_COPY,
  WORKTREE_SETUP_HINT_COPY,
  WORKTREE_FILES_COPY,
  WORKTREE_FILES_HINT_COPY,
  SERVICES_COPY,
  SERVICES_HINT_COPY,
} from "@aftermath/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Section } from "@/components/ui/section";
import { Textarea } from "@/components/ui/textarea";
import { actionErrorCopy, getMergeSettings, setMergeSettings } from "@/data/board";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { CARD_KEY_COPY, cardKeyIssue, cardKeyRefusalCopy, normalizeCardKeyInput } from "../card-key-view";
import { BlockRow, CheckSwitch, HINT, MONO_FIELD, NATIVE_SELECT, Row, SaveRow, Stepper, useDirty, useSettingsSheet } from "./rows";

/*
 * Advanced (UI v3 BoardSettingsSheetSlack): Before merging, Worktrees, Tests, Agents and Cards.
 * Each group loads and saves on its own, as each dialog did before the sheet; a group carries the
 * dialog's old testid (`board-merge-settings`, `board-test-settings`, …), so the specs that open
 * one from the board's `…` menu still find it.
 */

/** Opens one of the small dialogs on top of the sheet (allowed folders, environment, orphans). */
export type OpenSubDialog = (key: "folders" | "environment" | "orphans") => void;

export function AdvancedPane({ projectId, openDialog }: { projectId: string; openDialog: OpenSubDialog }) {
  return (
    <div className="flex flex-col gap-7">
      <MergeGroup projectId={projectId} />
      <WorktreesGroup projectId={projectId} openDialog={openDialog} />
      <TestsGroup projectId={projectId} />
      <AgentsGroup projectId={projectId} openDialog={openDialog} />
      <CardKeyGroup projectId={projectId} />
    </div>
  );
}

// ---------------------------------------------------------------- Before merging

const MERGE_COPY = {
  title: "Before merging",
  auto: "Merge automatically",
  autoHint: "Off: a Merge button on each card.",
  checks: "Merge checks",
  checksHint:
    'One command per line, cheapest first. "affected-unit-tests" and "affected-e2e-tests" run what the card touched; "packaging-externals" checks the packaging. Empty: no checks.',
  tooMany: `At most ${MERGE_CHECKS_MAX} checks, each up to ${MERGE_CHECK_MAX_CHARS} characters.`,
  profile: "Project profile",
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

/** The project's merge queue settings (`merge.auto`, `merge.checks`, the profile); owner only. */
function MergeGroup({ projectId }: { projectId: string }) {
  const sheet = useSettingsSheet();
  const [settings, setSettings] = useState<MergeSettings | null>(null);
  const pinned = settings?.pinnedPackageManager ?? null;
  const [auto, setAuto] = useState(true);
  const [checks, setChecks] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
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
  }, [projectId]);

  const edited: ProjectProfile | null =
    profile === null ? null : { ...profile, scripts: namesOf(scripts), workspaceScripts: namesOf(workspaceScripts) };
  const dirty =
    settings !== null &&
    (auto !== settings.auto ||
      checksText(checksOf(checks)) !== checksText(settings.checks) ||
      useDetected ||
      (edited !== null && !sameProfile(edited, settings.profile)));
  useDirty("merge", dirty);

  const save = async (): Promise<void> => {
    const list = checksOf(checks);
    if (list.length > MERGE_CHECKS_MAX || list.some((c) => c.length > MERGE_CHECK_MAX_CHARS)) {
      setError(MERGE_COPY.tooMany);
      return;
    }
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
    setAuto(r.settings.auto);
    setChecks(checksText(r.settings.checks));
    showProfile(r.settings.profile);
    setUseDetected(false);
    sheet.saved("merge");
  };

  const loading = settings === null || busy;
  return (
    <Section title={MERGE_COPY.title} data-testid="board-merge-settings" data-settings-group="merge">
      <Row label={MERGE_COPY.auto} hint={MERGE_COPY.autoHint} labelId="merge-settings-auto-label">
        <CheckSwitch data-testid="merge-settings-auto" aria-labelledby="merge-settings-auto-label" checked={auto} disabled={loading} onChange={setAuto} />
      </Row>
      <BlockRow
        label={MERGE_COPY.checks}
        htmlFor="merge-settings-checks"
        hint={MERGE_COPY.checksHint}
        aside={
          <button
            type="button"
            data-testid="merge-settings-reset"
            disabled={loading}
            onClick={() => settings !== null && setChecks(checksText(settings.defaultChecks))}
            className="min-h-6 text-ui-sm text-text-muted hover:text-text disabled:opacity-50"
          >
            {RESET_TO_DEFAULT_COPY}
          </button>
        }
      >
        <Textarea
          id="merge-settings-checks"
          data-testid="merge-settings-checks"
          value={checks}
          rows={4}
          disabled={loading}
          className="font-mono text-ui-sm md:text-ui-sm"
          onChange={(e) => setChecks(e.target.value)}
        />
      </BlockRow>
      {profile === null ? null : (
        <fieldset data-testid="merge-settings-profile" className="flex flex-col">
          <Row
            label={
              <>
                {MERGE_COPY.profile}{" "}
                <span data-testid="merge-settings-profile-source" className="text-ui-sm text-text-muted">
                  ({settings?.profileEdited === true && !useDetected ? MERGE_COPY.profileEdited : MERGE_COPY.profileDetected})
                </span>
              </>
            }
          >
            <button
              type="button"
              data-testid="merge-settings-profile-detected"
              disabled={loading}
              onClick={() => {
                if (settings === null) return;
                showProfile(settings.detectedProfile);
                setUseDetected(true);
              }}
              className="min-h-6 text-ui-sm text-text-muted hover:text-text disabled:opacity-50"
            >
              {MERGE_COPY.useDetected}
            </button>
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
          </Row>
          <Row label={MERGE_COPY.taskRunner}>
            <select
              data-testid="merge-settings-task-runner"
              aria-label={MERGE_COPY.taskRunner}
              value={profile.taskRunner}
              disabled={loading}
              className={NATIVE_SELECT}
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
          </Row>
          <Row label={MERGE_COPY.workspaces} labelId="merge-settings-workspaces-label">
            <CheckSwitch
              data-testid="merge-settings-workspaces"
              aria-labelledby="merge-settings-workspaces-label"
              checked={profile.workspaces}
              disabled={loading}
              onChange={(checked) => {
                setUseDetected(false);
                setProfile({ ...profile, workspaces: checked });
              }}
            />
          </Row>
          <Row label={MERGE_COPY.scripts}>
            <Input
              data-testid="merge-settings-scripts"
              aria-label={MERGE_COPY.scripts}
              value={scripts}
              disabled={loading}
              className={`${MONO_FIELD} w-64`}
              onChange={(e) => {
                setUseDetected(false);
                setScripts(e.target.value);
              }}
            />
          </Row>
          <Row label={MERGE_COPY.workspaceScripts} hint={MERGE_COPY.scriptsHint}>
            <Input
              data-testid="merge-settings-workspace-scripts"
              aria-label={MERGE_COPY.workspaceScripts}
              value={workspaceScripts}
              disabled={loading}
              className={`${MONO_FIELD} w-64`}
              onChange={(e) => {
                setUseDetected(false);
                setWorkspaceScripts(e.target.value);
              }}
            />
          </Row>
        </fieldset>
      )}
      <SaveRow error={error} testId="merge-settings-save" disabled={loading} onSave={() => void save()} />
    </Section>
  );
}

// ---------------------------------------------------------------- Worktrees

const WORKTREES_COPY = {
  title: "Worktrees",
  location: "Worktrees folder",
  orphans: "Orphaned worktrees",
  orphansHint: "Worktrees of deleted cards.",
  manage: "Manage",
} as const;

/**
 * AFT-584: where this project's card and chat worktrees are made (`project.worktreesDir`), outside
 * the project folder; and the orphaned worktrees list (its own dialog, over the sheet).
 */
function WorktreesGroup({ projectId, openDialog }: { projectId: string; openDialog: OpenSubDialog }) {
  const workspace = useWorkspace();
  const dir = workspace?.projects.find((e) => e.project.id === projectId)?.project.worktreesDir;
  return (
    <Section title={WORKTREES_COPY.title}>
      {dir === undefined ? null : (
        <div data-testid="board-worktrees-location">
          <Row label={WORKTREES_COPY.location} hint={<code className="break-all select-text">{dir}</code>} />
        </div>
      )}
      <Row label={WORKTREES_COPY.orphans} hint={WORKTREES_COPY.orphansHint}>
        <Button type="button" size="sm" variant="outline" data-testid="board-settings-orphans" onClick={() => openDialog("orphans")}>
          {WORKTREES_COPY.manage}
        </Button>
      </Row>
    </Section>
  );
}

// ---------------------------------------------------------------- Tests

const TEST_COPY = {
  title: "Tests",
  e2eCommand: "E2E command",
  projectFolder: "E2E project folder",
  projectFolderHint: "Relative to the card's worktree. Empty: the root.",
  projectFolderPlaceholder: "apps/web",
  appStartCommand: "App start command",
  appStartHint: "Only when the e2e config does not start the app.",
  appUrl: "App URL",
  appUrlPlaceholder: "http://127.0.0.1:3000",
  useSuggested: "Use suggested",
  appBoth: "Set both the App start command and the App URL, or neither.",
  timeout: "Test timeout (min)",
  testRuns: "Test runs at once",
  testRunsHint: "Across every project; saved at once.",
  fewerTestRuns: "Fewer test runs at once",
  moreTestRuns: "More test runs at once",
  timeoutRange: `The timeout must be ${TEST_TIMEOUT_MIN_MIN} to ${TEST_TIMEOUT_MIN_MAX} minutes.`,
  quarantineRelease: "Leave quarantine after (passes on main)",
  quarantineRange: `Leave quarantine after must be ${QUARANTINE_RELEASE_AFTER_MIN} to ${QUARANTINE_RELEASE_AFTER_MAX} passes.`,
  flakyRepeat: "Retry a flaky test (times)",
  flakyRepeatRange: `A flaky test's fix must run it ${FLAKY_REPEAT_MIN} to ${FLAKY_REPEAT_MAX} times.`,
  mainBatchHours: "Whole suite on main every (hours)",
  mainBatchRange: `The whole suite on main must run every ${MAIN_BATCH_HOURS_MIN} to ${MAIN_BATCH_HOURS_MAX} hours.`,
  found: "Found",
  missing: "No e2e config found. Set up e2e for this project, or set an E2E command.",
  e2eCommandSet: "No e2e config found; the E2E command runs the suite.",
  loadFailed: "Could not load the test settings.",
} as const;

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
  /** AFT-596: one path per line. */
  worktreeFiles: string;
  /** AFT-596: one service per line. */
  services: string;
};
type TestTextField = Exclude<keyof TestForm, "suiteUnsandboxed" | "testTurn" | "requireE2e">;
const NUMERIC: ReadonlySet<TestTextField> = new Set(["timeoutMin", "quarantineReleaseAfter", "flakyRepeat", "mainBatchHours"]);

const testFormOf = (s: TestSettings): TestForm => ({
  e2eCommand: s.e2eCommand,
  projectFolder: s.projectFolder,
  appStartCommand: s.appStartCommand,
  appUrl: s.appUrl,
  timeoutMin: String(s.timeoutMin),
  quarantineReleaseAfter: String(s.quarantineReleaseAfter),
  flakyRepeat: String(s.flakyRepeat ?? FLAKY_REPEAT_DEFAULT),
  mainBatchHours: String(s.mainBatchHours),
  suiteUnsandboxed: s.suiteUnsandboxed,
  testTurn: s.testTurn,
  requireE2e: s.requireE2e ?? false,
  worktreeSetup: s.worktreeSetup,
  worktreeFiles: s.worktreeFiles ?? "",
  services: s.services ?? "",
});

const intIn = (text: string, min: number, max: number): number | null => {
  const n = Number.parseInt(text, 10);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

/** The project's test settings (E2E command, app, timeouts, the test-writing turn). */
function TestsGroup({ projectId }: { projectId: string }) {
  const sheet = useSettingsSheet();
  const [settings, setSettings] = useState<TestSettings | null>(null);
  const [form, setForm] = useState<TestForm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** "Test runs at once" (`board.maxTestRuns`, machine-wide): null while it loads. */
  const [testRuns, setTestRuns] = useState<number | null>(null);

  useEffect(() => {
    let live = true;
    void call((c) => c.GetBoardSettings({})).then((r) => {
      if (live && r.ok) setTestRuns(r.value.maxTestRuns ?? MAX_TEST_RUNS_DEFAULT);
    });
    void call((c) => c.GetTestSettings({ projectId })).then((r) => {
      if (!live) return;
      if (!r.ok) {
        setError(TEST_COPY.loadFailed);
        return;
      }
      setError(null);
      setSettings(r.value);
      setForm(testFormOf(r.value));
    });
    return () => {
      live = false;
    };
  }, [projectId]);

  const dirty = form !== null && settings !== null && JSON.stringify(form) !== JSON.stringify(testFormOf(settings));
  useDirty("tests", dirty);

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

  const save = async (): Promise<void> => {
    if (form === null) return;
    const timeoutMin = intIn(form.timeoutMin, TEST_TIMEOUT_MIN_MIN, TEST_TIMEOUT_MIN_MAX);
    if (timeoutMin === null) return setError(TEST_COPY.timeoutRange);
    const quarantineReleaseAfter = intIn(form.quarantineReleaseAfter, QUARANTINE_RELEASE_AFTER_MIN, QUARANTINE_RELEASE_AFTER_MAX);
    if (quarantineReleaseAfter === null) return setError(TEST_COPY.quarantineRange);
    const flakyRepeat = intIn(form.flakyRepeat, FLAKY_REPEAT_MIN, FLAKY_REPEAT_MAX);
    if (flakyRepeat === null) return setError(TEST_COPY.flakyRepeatRange);
    const mainBatchHours = intIn(form.mainBatchHours, MAIN_BATCH_HOURS_MIN, MAIN_BATCH_HOURS_MAX);
    if (mainBatchHours === null) return setError(TEST_COPY.mainBatchRange);
    if ((form.appStartCommand.trim() === "") !== (form.appUrl.trim() === "")) return setError(TEST_COPY.appBoth);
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
        worktreeFiles: form.worktreeFiles,
        services: form.services,
      }),
    );
    setBusy(false);
    if (!r.ok) {
      setError(actionErrorCopy(r.error));
      return;
    }
    setError(null);
    setSettings(r.value);
    setForm(testFormOf(r.value));
    sheet.saved("tests");
  };

  const set = (patch: Partial<TestForm>): void => setForm((f) => (f === null ? f : { ...f, ...patch }));
  const field = (key: TestTextField, label: string, testId: string, hint?: ReactNode, placeholder?: string) => (
    <Row label={label} hint={hint}>
      <Input
        data-testid={testId}
        aria-label={label}
        className={`${MONO_FIELD} w-64`}
        value={form?.[key] ?? ""}
        placeholder={placeholder}
        inputMode={NUMERIC.has(key) ? "numeric" : undefined}
        disabled={form === null || busy}
        onChange={(e) => set({ [key]: e.target.value })}
      />
    </Row>
  );
  const suggested = settings?.suggestedWorktreeSetup ?? "";
  const listField = (key: "worktreeFiles" | "services", label: string, hint: string, suggestion: string) => {
    const id = `test-settings-${key === "worktreeFiles" ? "worktree-files" : "services"}`;
    return (
      <BlockRow
        label={label}
        htmlFor={id}
        hint={hint}
        aside={
          form !== null && form[key].trim() === "" && suggestion !== "" ? (
            <button
              type="button"
              data-testid={`${id}-suggested`}
              disabled={busy}
              onClick={() => set({ [key]: suggestion })}
              className="min-h-6 text-ui-sm text-text-muted hover:text-text disabled:opacity-50"
            >
              {TEST_COPY.useSuggested}
            </button>
          ) : undefined
        }
      >
        <Textarea
          id={id}
          data-testid={id}
          value={form?.[key] ?? ""}
          placeholder={suggestion || undefined}
          rows={3}
          disabled={form === null || busy}
          className="font-mono text-ui-sm md:text-ui-sm"
          onChange={(e) => set({ [key]: e.target.value })}
        />
      </BlockRow>
    );
  };

  return (
    <Section title={TEST_COPY.title} data-testid="board-test-settings" data-settings-group="tests">
      {settings === null ? null : (
        <p data-testid="test-settings-detected" className={`${HINT} px-3.5 py-2.5`}>
          {settings.detected !== null ? `${TEST_COPY.found} ${settings.detected}` : settings.e2eCommand !== "" ? TEST_COPY.e2eCommandSet : TEST_COPY.missing}
        </p>
      )}
      {/* AFT-563: the project's package.json e2e scripts; "Use" fills the E2E command and folder. */}
      {settings === null || (settings.scripts ?? []).length === 0 ? null : (
        <div data-testid="test-settings-scripts" data-slot="setting-row" className="flex flex-col gap-1 px-3.5 py-2.5">
          <span className="text-ui-base text-text">{E2E_SCRIPTS_FOUND_COPY}</span>
          {(settings.scripts ?? []).map((s) => (
            <div key={`${s.folder}:${s.script}`} className="flex items-center gap-2">
              <code className="flex-1 truncate font-mono text-ui-sm text-text-muted">{s.folder === "" ? s.command : `${s.folder}: ${s.command}`}</code>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="test-settings-use-script"
                disabled={form === null || busy}
                onClick={() => set({ e2eCommand: s.command, projectFolder: s.folder })}
              >
                {USE_E2E_SCRIPT_COPY}
              </Button>
            </div>
          ))}
        </div>
      )}
      {field("e2eCommand", TEST_COPY.e2eCommand, "test-settings-e2e-command", undefined, settings?.defaultCommand)}
      {field("projectFolder", TEST_COPY.projectFolder, "test-settings-project-folder", TEST_COPY.projectFolderHint, TEST_COPY.projectFolderPlaceholder)}
      {field("appStartCommand", TEST_COPY.appStartCommand, "test-settings-app-command", TEST_COPY.appStartHint)}
      {field("appUrl", TEST_COPY.appUrl, "test-settings-app-url", undefined, TEST_COPY.appUrlPlaceholder)}
      {field(
        "worktreeSetup",
        WORKTREE_SETUP_COPY,
        "test-settings-worktree-setup",
        form !== null && form.worktreeSetup.trim() === "" && suggested !== "" ? (
          <button
            type="button"
            data-testid="test-settings-worktree-setup-suggested"
            disabled={busy}
            onClick={() => set({ worktreeSetup: suggested })}
            className="text-left underline underline-offset-2 hover:text-text"
          >
            {`${TEST_COPY.useSuggested}: ${suggested}`}
          </button>
        ) : (
          WORKTREE_SETUP_HINT_COPY
        ),
        suggested || undefined,
      )}
      {/* AFT-596: the gitignored files every card worktree gets, and the services checked before tests. */}
      {listField("worktreeFiles", WORKTREE_FILES_COPY, WORKTREE_FILES_HINT_COPY, settings?.suggestedWorktreeFiles ?? "")}
      {listField("services", SERVICES_COPY, SERVICES_HINT_COPY, settings?.suggestedServices ?? "")}
      <Row label={TEST_COPY.testRuns} hint={TEST_COPY.testRunsHint}>
        <Stepper
          testId="test-settings-test-runs"
          value={testRuns}
          min={MAX_TEST_RUNS_MIN}
          max={MAX_TEST_RUNS_MAX}
          disabled={busy}
          fewer={TEST_COPY.fewerTestRuns}
          more={TEST_COPY.moreTestRuns}
          onChange={(n) => void changeTestRuns(n)}
        />
      </Row>
      {field("timeoutMin", TEST_COPY.timeout, "test-settings-timeout")}
      {field("flakyRepeat", TEST_COPY.flakyRepeat, "test-settings-flaky-repeat")}
      {field("quarantineReleaseAfter", TEST_COPY.quarantineRelease, "test-settings-quarantine-release")}
      {/* 2026-12-13: the whole suite runs on main per batch of merges, never on a card; review
          2026-12-14: only with an enabled nightly task and the suite outside the sandbox. */}
      {field(
        "mainBatchHours",
        TEST_COPY.mainBatchHours,
        "test-settings-main-batch-hours",
        <span data-testid="test-settings-main-batch">{settings?.mainBatchOn === false ? MAIN_BATCH_OFF_COPY : MAIN_BATCH_COPY}</span>,
      )}
      <Row label={SUITE_UNSANDBOXED_COPY} hint={SUITE_UNSANDBOXED_HINT_COPY} labelId="test-settings-unsandboxed-label">
        <CheckSwitch
          data-testid="test-settings-unsandboxed"
          aria-labelledby="test-settings-unsandboxed-label"
          checked={form?.suiteUnsandboxed ?? false}
          disabled={form === null || busy}
          onChange={(checked) => set({ suiteUnsandboxed: checked })}
        />
      </Row>
      <Row label={REQUIRE_E2E_COPY} hint={REQUIRE_E2E_HINT_COPY} labelId="test-settings-require-e2e-label">
        <CheckSwitch
          data-testid="test-settings-require-e2e"
          aria-labelledby="test-settings-require-e2e-label"
          checked={form?.requireE2e ?? false}
          disabled={form === null || busy}
          onChange={(checked) => set({ requireE2e: checked })}
        />
      </Row>
      <fieldset data-testid="test-settings-test-turn" data-slot="setting-row" className="flex flex-col gap-1.5 px-3.5 py-2.5">
        <legend className="mb-1 text-ui-base text-text">{TEST_TURN_COPY}</legend>
        {TEST_TURN_MODES.map((mode) => (
          <label key={mode} className="flex items-center gap-2">
            <input
              type="radio"
              name="test-turn"
              data-testid={`test-settings-test-turn-${mode}`}
              className="size-6 shrink-0 accent-text"
              checked={(form?.testTurn ?? "auto") === mode}
              disabled={form === null || busy}
              onChange={() => set({ testTurn: mode })}
            />
            <span className="text-ui-base text-text">{TEST_TURN_MODE_COPY[mode]}</span>
          </label>
        ))}
        <span className={HINT}>{TEST_TURN_HINT_COPY}</span>
      </fieldset>
      <SaveRow error={error} testId="test-settings-save" disabled={form === null || busy} onSave={() => void save()} />
    </Section>
  );
}

// ---------------------------------------------------------------- Agents

const AGENT_COPY = {
  title: "Agents",
  manageHint: "Off: no agent gets the board tools.",
  depthHint: "Agent-started runs in a row before you continue.",
  loadFailed: "Could not load the agent settings.",
  fewer: "Shallower chains",
  more: "Deeper chains",
  folders: "Folders agents can write",
  environment: "Environment and secrets",
  manage: "Manage",
  envTitle: "Extra environment for sandboxed agents (this project)",
  envHint: `Names of the app's environment variables this project's card and review agents also get, separated by commas or spaces (up to ${AGENT_ENV_ALLOW_MAX}). Tools may need some of: ${AGENT_ENV_ALLOW_SUGGESTIONS.join(", ")} (each by its full name; no wildcards). Credentials such as ANTHROPIC_API_KEY stay removed.`,
  envPlaceholder: "SHELL, TERM, NVM_DIR",
  envSaved: "Saved.",
  envLoadFailed: "Could not load the extra environment.",
  envTooMany: `At most ${AGENT_ENV_ALLOW_MAX} names.`,
  useDefault: "Use the default",
} as const;

const envInvalidName = (name: string): string => `"${name}" is not an environment variable name (letters, digits and _, not starting with a digit).`;
const AGENT_FIELDS = ["agentsManageCards", "agentRunDepth"] as const;

/**
 * "Let agents manage cards" and the run depth (this board's; saved at once), the card agent and
 * reviewer (with more than one agent), the extra environment (its own Save), and the folders and
 * environment dialogs.
 */
function AgentsGroup({ projectId, openDialog }: { projectId: string; openDialog: OpenSubDialog }) {
  const [settings, setSettings] = useState<BoardSettingsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The env field's text (null: loading or failed), its stored form, and its own message. */
  const [env, setEnv] = useState<string | null>(null);
  const [envStored, setEnvStored] = useState("");
  const [envNote, setEnvNote] = useState<{ readonly text: string; readonly alert: boolean } | null>(null);
  const [agents, setAgents] = useState<ReadonlyArray<AgentInfo>>([]);
  const [boardAgents, setBoardAgents] = useState<BoardAgentSettings | null>(null);
  useDirty("agents-env", env !== null && env.trim() !== envStored);

  useEffect(() => {
    let live = true;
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
    void call((c) => c.GetBoardSettings({ projectId })).then((r) => {
      if (!live) return;
      if (!r.ok) {
        setError(AGENT_COPY.loadFailed);
        return;
      }
      setSettings(r.value);
    });
    void Promise.all([call((c) => c.GetAgents({})), call((c) => c.GetBoardAgents({ projectId }))]).then(([list, current]) => {
      if (!live) return;
      if (list.ok) setAgents(list.value);
      if (current.ok) setBoardAgents(current.value);
      else setError(AGENT_COPY.loadFailed);
    });
    return () => {
      live = false;
    };
  }, [projectId]);

  const save = async (patch: { agentsManageCards?: boolean; agentRunDepth?: number; reset?: Array<(typeof AGENT_FIELDS)[number]> }): Promise<void> => {
    setBusy(true);
    const r = await call((c) => c.SetBoardSettings({ projectId, ...patch }));
    setBusy(false);
    if (!r.ok) {
      setError(actionErrorCopy(r.error));
      return;
    }
    setError(null);
    setSettings(r.value);
  };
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

  const depth = settings?.agentRunDepth ?? null;
  const overridden = AGENT_FIELDS.filter((f) => settings?.overridden?.includes(f) === true);
  return (
    <Section
      title={AGENT_COPY.title}
      data-testid="board-agent-settings"
      data-settings-group="agents"
      actions={
        overridden.length === 0 ? undefined : (
          <button
            type="button"
            data-testid="agent-settings-use-default"
            disabled={busy}
            onClick={() => void save({ reset: overridden })}
            className="min-h-6 text-ui-sm text-text-muted hover:text-text disabled:opacity-50"
          >
            {AGENT_COPY.useDefault}
          </button>
        )
      }
    >
      <Row label={LET_AGENTS_MANAGE_CARDS_COPY} hint={AGENT_COPY.manageHint} labelId="agent-settings-manage-label">
        <CheckSwitch
          data-testid="agent-settings-manage"
          aria-labelledby="agent-settings-manage-label"
          checked={settings?.agentsManageCards ?? false}
          disabled={settings === null || busy}
          onChange={(checked) => void save({ agentsManageCards: checked })}
        />
      </Row>
      <Row label={AGENT_RUN_DEPTH_COPY} hint={AGENT_COPY.depthHint}>
        <Stepper
          testId="agent-settings-depth"
          value={depth}
          min={AGENT_RUN_DEPTH_MIN}
          max={AGENT_RUN_DEPTH_MAX}
          disabled={busy}
          fewer={AGENT_COPY.fewer}
          more={AGENT_COPY.more}
          onChange={(n) => void save({ agentRunDepth: n })}
        />
      </Row>
      {agents.length > 1 ? (
        <>
          <fieldset data-testid="agent-settings-default-agent" data-slot="setting-row" className="flex flex-col gap-1.5 px-3.5 py-2.5">
            <legend className="mb-1 text-ui-base text-text">{DEFAULT_AGENT_COPY}</legend>
            {agents.map((a) => (
              <label key={a.id} className="flex items-center gap-2">
                <input
                  type="radio"
                  name="default-agent"
                  data-testid={`agent-settings-default-agent-${a.id}`}
                  className="size-6 shrink-0 accent-text"
                  checked={boardAgents?.defaultAgent === a.id}
                  disabled={boardAgents === null || busy}
                  onChange={() => void saveAgents({ defaultAgent: a.id })}
                />
                <span className="text-ui-base text-text">{a.label}</span>
              </label>
            ))}
          </fieldset>
          <fieldset data-testid="agent-settings-review-agent" data-slot="setting-row" className="flex flex-col gap-1.5 px-3.5 py-2.5">
            <legend className="mb-1 text-ui-base text-text">{REVIEW_AGENT_COPY}</legend>
            {REVIEW_AGENT_MODES.map((mode) => (
              <label key={mode} className="flex items-center gap-2">
                <input
                  type="radio"
                  name="review-agent"
                  data-testid={`agent-settings-review-agent-${mode}`}
                  className="size-6 shrink-0 accent-text"
                  checked={boardAgents?.reviewAgent === mode}
                  disabled={boardAgents === null || busy}
                  onChange={() => void saveAgents({ reviewAgent: mode })}
                />
                <span className="text-ui-base text-text">{REVIEW_AGENT_MODE_COPY[mode]}</span>
              </label>
            ))}
            <span className={HINT}>{REVIEW_AGENT_HINT_COPY}</span>
          </fieldset>
        </>
      ) : null}
      <BlockRow label={AGENT_COPY.envTitle} htmlFor="agent-settings-env" hint={AGENT_COPY.envHint}>
        <div className="flex items-center gap-2">
          <Input
            id="agent-settings-env"
            data-testid="agent-settings-env"
            className={MONO_FIELD}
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
          <Button type="button" size="sm" data-testid="agent-settings-env-save" disabled={env === null || busy || env.trim() === envStored} onClick={() => void saveEnv()}>
            Save
          </Button>
        </div>
        {envNote === null ? null : (
          <p data-testid="agent-settings-env-note" role={envNote.alert ? "alert" : "status"} className={`text-ui-sm ${envNote.alert ? "text-danger" : "text-text-muted"}`}>
            {envNote.text}
          </p>
        )}
      </BlockRow>
      <Row label={AGENT_COPY.folders}>
        <Button type="button" size="sm" variant="outline" data-testid="board-settings-folders" onClick={() => openDialog("folders")}>
          {AGENT_COPY.manage}
        </Button>
      </Row>
      <Row label={AGENT_COPY.environment}>
        <Button type="button" size="sm" variant="outline" data-testid="board-settings-environment" onClick={() => openDialog("environment")}>
          {AGENT_COPY.manage}
        </Button>
      </Row>
      {error === null ? null : (
        <p role="alert" className="px-3.5 py-2.5 text-ui-sm text-danger">
          {error}
        </p>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------- Cards

/**
 * Card keys: the project's key (`project.cardKey`, "AFT"), typed in upper case and saved with
 * `SetProjectKey` (owner only). The cards keep their numbers. A save stays in the sheet with "Saved.".
 */
function CardKeyGroup({ projectId }: { projectId: string }) {
  const workspace = useWorkspace();
  const stored = workspace?.projects.find((e) => e.project.id === projectId)?.project.cardKey ?? "";
  const [key, setKey] = useState(stored);
  const [saved, setSaved] = useState(stored);
  const [note, setNote] = useState<{ readonly text: string; readonly alert: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  useDirty("cardKey", key !== saved);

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

  return (
    <Section title="Cards" data-testid="board-card-key-settings" data-settings-group="cardKey">
      <Row
        label={CARD_KEY_COPY.label}
        hint={
          note === null ? undefined : (
            <span data-testid="card-key-settings-note" role={note.alert ? "alert" : "status"} className={note.alert ? "text-danger" : undefined}>
              {note.text}
            </span>
          )
        }
      >
        <Input
          id="card-key-settings-key"
          data-testid="card-key-settings-key"
          aria-label={CARD_KEY_COPY.label}
          className={`${MONO_FIELD} w-28 uppercase`}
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
        <Button type="button" size="sm" data-testid="card-key-settings-save" disabled={busy || key === saved} onClick={() => void save()}>
          {CARD_KEY_COPY.save}
        </Button>
      </Row>
    </Section>
  );
}

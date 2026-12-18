import {
  BOARD_SETUP_TEMPLATE_IDS,
  type BoardColumnDef,
  type BoardSetup,
  type BoardSetupProposal,
  type BoardSetupWarning,
  defaultBoardColumns,
} from "@aftermath/contracts";
import type { IconName } from "@/components/ui/icon";

/*
 * The New board and Board setup sheets' view model (UI v3 NewBoardSheetSlack, BoardSetupSheetSlack):
 * the workflow templates as real column sets, and what the setup screen shows and writes.
 */

// ---------------------------------------------------------------- workflow templates

/** The server checks an agent's suggestion against the same ids. */
export const BOARD_TEMPLATE_IDS = BOARD_SETUP_TEMPLATE_IDS;
export type BoardTemplateId = (typeof BOARD_TEMPLATE_IDS)[number];

export type BoardTemplate = {
  readonly id: BoardTemplateId;
  readonly name: string;
  readonly icon: IconName;
  readonly blurb: string;
  /** The board's columns with this template. `ship` is the fixed set (nothing stored). */
  readonly columns: ReadonlyArray<BoardColumnDef>;
};

/** The fixed columns with some renamed or given another action; every stage keeps one column. */
const withColumns = (patch: Partial<Record<string, Partial<BoardColumnDef>>>): ReadonlyArray<BoardColumnDef> =>
  defaultBoardColumns().map((c) => ({ ...c, ...patch[c.id] }));

export const BOARD_TEMPLATES: ReadonlyArray<BoardTemplate> = [
  {
    id: "ship",
    name: "Ship code",
    icon: "branch",
    blurb: "Agents build, review, test and merge",
    columns: defaultBoardColumns(),
  },
  {
    id: "triage",
    name: "Bug triage",
    icon: "bug",
    blurb: "Reproduce first, then fix",
    columns: withColumns({
      backlog: { name: "Triage" },
      in_progress: { name: "Fix", prompt: "Reproduce the bug first, with a failing test, then fix it." },
    }),
  },
  {
    id: "research",
    name: "Research",
    icon: "search",
    blurb: "An agent explores, you read the write-up",
    columns: withColumns({
      backlog: { name: "Questions" },
      in_progress: { name: "Exploring", action: "research" },
      review: { name: "Write-up", action: "ask" },
    }),
  },
  {
    id: "blank",
    name: "Blank",
    icon: "add",
    blurb: "Agents build, you review each card",
    columns: withColumns({ in_progress: { name: "Doing" }, review: { action: "ask" } }),
  },
];

export const templateById = (id: string | undefined): BoardTemplate | undefined => BOARD_TEMPLATES.find((t) => t.id === id);

/** "Backlog → To do → …": a column set as the sheets show it. */
export const columnChain = (columns: ReadonlyArray<Pick<BoardColumnDef, "name">>): string => columns.map((c) => c.name).join(" → ");

const sameColumns = (a: ReadonlyArray<BoardColumnDef>, b: ReadonlyArray<BoardColumnDef>): boolean =>
  a.length === b.length && a.every((c, i) => JSON.stringify(c) === JSON.stringify(b[i]));

/** The template a board's columns are (fixed columns: Ship code), or null for columns of its own. */
export const templateOf = (columns: ReadonlyArray<BoardColumnDef>, custom: boolean): BoardTemplateId | null =>
  !custom ? "ship" : (BOARD_TEMPLATES.find((t) => t.id !== "ship" && sameColumns(t.columns, columns))?.id ?? null);

/**
 * What `SetBoardColumns` gets for a picked template, or null when the board already has it.
 * Ship code is the fixed set: an empty list (nothing stored).
 */
export const templateWrite = (
  picked: BoardTemplateId | null,
  current: ReadonlyArray<BoardColumnDef>,
  custom: boolean,
): ReadonlyArray<BoardColumnDef> | null => {
  if (picked === null || picked === templateOf(current, custom)) return null;
  return picked === "ship" ? [] : (templateById(picked)?.columns ?? null);
};

// ---------------------------------------------------------------- what we found

export type SetupRowId = "packageManager" | "workspaces" | "scripts" | "e2e" | "worktreeSetup" | "worktreeFiles" | "services" | "mergeChecks";

/** Which rows each scan warning belongs to (`project-missing` is the whole scan's). */
const WARNING_ROWS: Readonly<Record<BoardSetupWarning["code"], ReadonlyArray<SetupRowId>>> = {
  "project-missing": [],
  "no-package-json": ["packageManager", "scripts"],
  "no-lockfile": ["packageManager"],
  "pin-unavailable": ["packageManager"],
  "no-default-checks": ["mergeChecks"],
  "no-e2e": ["e2e"],
  "no-ci": ["mergeChecks"],
};

/** Each row's warning message (its first), for the rows that have one. */
export const rowWarnings = (warnings: ReadonlyArray<BoardSetupWarning>): Partial<Record<SetupRowId, string>> => {
  const out: Partial<Record<SetupRowId, string>> = {};
  for (const w of warnings) for (const row of WARNING_ROWS[w.code]) out[row] ??= w.message;
  return out;
};

/** The scan's warning about the project itself (its folder is gone), if any. */
export const scanWarning = (warnings: ReadonlyArray<BoardSetupWarning>): string | null =>
  warnings.find((w) => WARNING_ROWS[w.code].length === 0)?.message ?? null;

const RUNNER_COPY = { corepack: "run through corepack", path: "from PATH", unavailable: "not installed: installs fail" } as const;
const SOURCE_COPY = { packageManager: "pinned in package.json", devEngines: "pinned in devEngines" } as const;

export const packageManagerLine = (s: BoardSetup): { readonly value: string; readonly detail: string } => {
  const pm = s.packageManager;
  const value = pm.pinned === null ? pm.name : `${pm.pinned.name} ${pm.pinned.version}`;
  const parts = [pm.lockfile ?? "no lockfile"];
  parts.push(pm.pinned === null ? "not pinned, from PATH" : `${SOURCE_COPY[pm.pinned.source]}, ${RUNNER_COPY[pm.pinned.runner]}`);
  return { value, detail: parts.join(" · ") };
};

const RUNNER_NAMES = { none: null, turbo: "Turborepo", nx: "Nx", vp: "Vite+" } as const;

export const workspacesLine = (s: BoardSetup): { readonly value: string; readonly runner: string | null; readonly detail: string } => {
  const w = s.workspaces;
  if (!w.enabled) return { value: "One package", runner: RUNNER_NAMES[w.taskRunner], detail: "No workspaces" };
  const n = w.packages.length;
  return {
    value: `${n} ${n === 1 ? "package" : "packages"}`,
    runner: RUNNER_NAMES[w.taskRunner],
    detail: w.taskRunner === "none" ? "No task runner" : `Task runner ${w.taskRunner}`,
  };
};

/** The scripts found, root first, each once. */
export const scriptNames = (s: BoardSetup): ReadonlyArray<string> => [...new Set([...s.scripts, ...s.workspaceScripts])];

/** The E2E command a suite runs now: the stored one, else the config's, else the one found. */
export const effectiveE2e = (s: BoardSetup): string =>
  s.e2e.command !== "" ? s.e2e.command : s.e2e.configFile !== null ? s.e2e.defaultCommand : (s.e2e.suggestedCommand ?? "");

/** The worktree setup a card runs: the stored one, else the one the project's files suggest. */
export const effectiveWorktreeSetup = (s: BoardSetup): string => (s.worktreeSetup.current !== "" ? s.worktreeSetup.current : s.worktreeSetup.suggested);

/** AFT-596: the worktree files (or services) the board uses: the stored ones, else the ones the project suggests. */
export const effectiveEnv = (s: BoardSetup, key: "worktreeFiles" | "services"): string => {
  const v = s[key];
  return v === undefined ? "" : v.current !== "" ? v.current : v.suggested;
};

// ---------------------------------------------------------------- the owner's edits

export type SetupDraft = {
  readonly e2eCommand: string;
  readonly worktreeSetup: string;
  /** AFT-596: one gitignored path per line; null: the detection is not read yet (nothing written). */
  readonly worktreeFiles: string | null;
  /** AFT-596: one service per line; null: the detection is not read yet (nothing written). */
  readonly services: string | null;
  /** One check per line. */
  readonly checks: string;
  readonly autoMerge: boolean;
};

export const setupDraft = (s: BoardSetup): SetupDraft => ({
  e2eCommand: effectiveE2e(s),
  worktreeSetup: effectiveWorktreeSetup(s),
  worktreeFiles: effectiveEnv(s, "worktreeFiles"),
  services: effectiveEnv(s, "services"),
  checks: s.mergeChecks.current.map((c) => c.command).join("\n"),
  autoMerge: s.mergeChecks.autoMerge,
});

export const parseChecks = (text: string): ReadonlyArray<string> =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");

export type ApplyFields = {
  mergeChecks?: string[];
  autoMerge?: boolean;
  e2eCommand?: string;
  worktreeSetup?: string;
  worktreeFiles?: string;
  services?: string;
};

/**
 * What `ApplyBoardSetup` writes: only what differs from what is stored. A command found (not
 * stored) is written so the board keeps it: the suggested worktree setup, and an E2E command
 * found in scripts when the project has no e2e config to run by default.
 */
export const applyFields = (s: BoardSetup, d: SetupDraft): ApplyFields => {
  const out: ApplyFields = {};
  const e2e = d.e2eCommand.trim();
  const storedE2eRuns = s.e2e.command !== "" || s.e2e.configFile !== null;
  if (e2e !== effectiveE2e(s).trim() || (!storedE2eRuns && e2e !== "")) out.e2eCommand = e2e;
  const setup = d.worktreeSetup.trim();
  if (setup !== s.worktreeSetup.current.trim()) out.worktreeSetup = setup;
  // AFT-596: written when it differs from what is stored, so a suggestion found is kept.
  for (const key of ["worktreeFiles", "services"] as const) {
    const draft = d[key];
    if (draft === null) continue;
    const v = draft.trim();
    if (s[key] !== undefined && v !== s[key].current.trim()) out[key] = v;
  }
  const checks = parseChecks(d.checks);
  const now = s.mergeChecks.current.map((c) => c.command);
  if (checks.length !== now.length || checks.some((c, i) => c !== now[i])) out.mergeChecks = [...checks];
  if (d.autoMerge !== s.mergeChecks.autoMerge) out.autoMerge = d.autoMerge;
  return out;
};

/** "Scanned 4 s ago": when the checkout was read. */
export const scannedAgo = (scannedAt: string, now: number): string => {
  const at = Date.parse(scannedAt);
  if (Number.isNaN(at)) return "Scanned";
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 5) return "Scanned just now";
  if (s < 60) return `Scanned ${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `Scanned ${m} min ago`;
  return `Scanned ${Math.round(m / 60)} h ago`;
};

// ---------------------------------------------------------------- the agent's proposal

/** The proposal as the sheet's editable draft (what `ApplyBoardSetup` would write). */
export const proposalDraft = (p: BoardSetupProposal): SetupDraft => ({
  e2eCommand: p.e2eCommand.value ?? "",
  worktreeSetup: p.worktreeSetup.value,
  // AFT-596: the agent proposes no environment: the detection's fills them (`withEnvironment`).
  worktreeFiles: null,
  services: null,
  checks: p.mergeChecks.map((c) => c.command).join("\n"),
  autoMerge: p.autoMerge.value,
});

/** AFT-596: a draft whose worktree files and services are not read yet, filled from the detection. */
export const withEnvironment = (d: SetupDraft, s: BoardSetup): SetupDraft =>
  d.worktreeFiles !== null && d.services !== null
    ? d
    : {
        ...d,
        worktreeFiles: d.worktreeFiles ?? effectiveEnv(s, "worktreeFiles"),
        services: d.services ?? effectiveEnv(s, "services"),
      };

/**
 * The workflow the sheet starts on: New board's pick, else the agent's suggestion, but never a
 * reset of a board that has columns of its own (undefined: keep them; the owner may still pick).
 */
export const startingTemplate = (
  fromNewBoard: BoardTemplateId | undefined,
  suggested: BoardTemplateId | undefined,
  custom: boolean,
): BoardTemplateId | undefined => fromNewBoard ?? (custom ? undefined : suggested);

/** "pnpm 10.18.2": the proposal's package manager. */
export const proposedManager = (p: BoardSetupProposal): string =>
  p.packageManager.version === undefined ? p.packageManager.name : `${p.packageManager.name} ${p.packageManager.version}`;

/** "Last set up 3 min ago" (Board settings › General); null: never set up. */
export const lastSetUpCopy = (at: string | null, now: number): string | null => {
  if (at === null) return null;
  const t = Date.parse(at);
  if (Number.isNaN(t)) return null;
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "Last set up just now";
  const m = Math.round(s / 60);
  if (m < 60) return `Last set up ${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `Last set up ${h} h ago`;
  return `Last set up ${Math.round(h / 24)} days ago`;
};

/** "0:42": how long the agent has been reading. */
export const elapsed = (startedAt: string, now: number): string => {
  const t = Date.parse(startedAt);
  const s = Number.isNaN(t) ? 0 : Math.max(0, Math.floor((now - t) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

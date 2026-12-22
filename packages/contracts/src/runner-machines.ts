import { Schema } from "effect";

/*
 * Runner machines (AFT-627): every machine Aftermath can use states what it can run (its
 * capabilities, probed by its own server), and a project states, per board column, which machines
 * may run that column and what the column needs. This Mac is the default for every column. The
 * matching is pure (`qualifyMachines`), so Settings shows per column which machines qualify and
 * why the others do not. Browser-safe: Schema, constants and pure functions only.
 */

// ---------------------------------------------------------------- capabilities

/** The operating systems a requirement can name (`process.platform`'s words). */
export const RUNNER_OSES = ["darwin", "linux"] as const;
export const RunnerOs = Schema.Literals(RUNNER_OSES);
export type RunnerOs = typeof RunnerOs.Type;

/** The package managers a probe looks for. */
export const PACKAGE_MANAGERS = ["pnpm", "npm", "yarn", "bun"] as const;

/** A local service a probe tries (a TCP connect on loopback). */
export const PROBED_SERVICES = [
  { name: "postgres", port: 5432 },
  { name: "mysql", port: 3306 },
  { name: "redis", port: 6379 },
  { name: "mongodb", port: 27017 },
] as const;

/** A tool and its version (null: present, version not read). */
export const ToolVersion = Schema.Struct({ name: Schema.String, version: Schema.NullOr(Schema.String) });
export type ToolVersion = typeof ToolVersion.Type;

/**
 * What a machine can run, as its own server probed it (`GetHostCapabilities`). A probe that could
 * not tell leaves the field null (never "false" when nobody looked).
 */
export const MachineCapabilities = Schema.Struct({
  /** `process.platform` (`darwin`, `linux`, …) and `process.arch` (`arm64`, `x64`). */
  os: Schema.String,
  arch: Schema.String,
  /** The OS release as people read it ("macOS 26.1", "Ubuntu 24.04"); null: not known. */
  osVersion: Schema.NullOr(Schema.String),
  cpuModel: Schema.NullOr(Schema.String),
  cores: Schema.Number,
  memTotal: Schema.Number,
  /** Test runs at once on this machine and how many are free now; null: not known (no board). */
  testSlots: Schema.NullOr(Schema.Struct({ total: Schema.Number, free: Schema.Number })),
  /** Xcode's version (macOS only); null: none. */
  xcode: Schema.NullOr(Schema.String),
  /** Available iOS simulators; null: none or not macOS. */
  simulators: Schema.NullOr(Schema.Number),
  /** Docker's daemon answered (its server version); null: no Docker, or its daemon is not running. */
  docker: Schema.NullOr(Schema.String),
  /** A display an Electron app or a headed browser can open on. */
  display: Schema.Boolean,
  /** Node on the PATH (its version); null: none. */
  node: Schema.NullOr(Schema.String),
  packageManagers: Schema.Array(ToolVersion),
  /** Local services that answered on their usual port (`PROBED_SERVICES`). */
  services: Schema.Array(Schema.String),
  /** When it was probed (ISO). */
  probedAt: Schema.String,
});
export type MachineCapabilities = typeof MachineCapabilities.Type;

/** A machine's capabilities are probed again this often (free test slots are read on every ask). */
export const CAPABILITIES_REFRESH_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------- placement (per project, per column)

/** The columns that run something, and so may run elsewhere. */
export const PLACEMENT_COLUMNS = ["implement", "review", "test", "merge"] as const;
export const PlacementColumn = Schema.Literals(PLACEMENT_COLUMNS);
export type PlacementColumn = typeof PlacementColumn.Type;

/** What a column can need of a machine besides its OS. */
export const PLACEMENT_NEEDS = ["docker", "xcode", "simulator", "display", "node"] as const;
export const PlacementNeed = Schema.Literals(PLACEMENT_NEEDS);
export type PlacementNeed = typeof PlacementNeed.Type;

/**
 * Which machines may run a column: `this-mac` (the default: only this Mac), `any` (any machine
 * meeting the needs), `chosen` (only `machineIds`, and only those meeting the needs).
 */
export const PLACEMENT_SCOPES = ["this-mac", "any", "chosen"] as const;
export const PlacementScope = Schema.Literals(PLACEMENT_SCOPES);
export type PlacementScope = typeof PlacementScope.Type;

export const ColumnPlacement = Schema.Struct({
  scope: PlacementScope,
  machineIds: Schema.Array(Schema.String.check(Schema.isMaxLength(128))).check(Schema.isMaxLength(64)),
  /** The OSes allowed; empty: any. */
  os: Schema.Array(RunnerOs),
  needs: Schema.Array(PlacementNeed),
});
export type ColumnPlacement = typeof ColumnPlacement.Type;

/** AFT-629: at most this many merge checks are placed on their own. */
export const MERGE_CHECK_PLACEMENTS_MAX = 32;
/** AFT-629: a merge check's key is its entry in `merge.checks` (the command or token), at most this long. */
export const MERGE_CHECK_KEY_MAX = 2000;
/** At most this many custom board columns are placed on their own. */
export const COLUMN_PLACEMENTS_MAX = 64;
/** A board column id key in `ProjectPlacement.columns` is at most this long. */
export const COLUMN_PLACEMENT_ID_MAX = 64;

/** Maps a built-in board column / stage id to its `PlacementColumn`, if it runs work. */
export const PLACEMENT_STAGE_FOR_COLUMN: Readonly<Record<string, PlacementColumn>> = {
  in_progress: "implement",
  implement: "implement",
  review: "review",
  test: "test",
  merge: "merge",
};

/** The placement stage for a board stage or column id; null for non-runnable stages (`backlog`, `todo`, `done`). */
export const placementStageFor = (stage: string): PlacementColumn | null =>
  Object.hasOwn(PLACEMENT_STAGE_FOR_COLUMN, stage) ? PLACEMENT_STAGE_FOR_COLUMN[stage]! : null;

export const ProjectPlacement = Schema.Struct({
  projectId: Schema.String,
  implement: ColumnPlacement,
  review: ColumnPlacement,
  test: ColumnPlacement,
  /** The merge checks' default placement (the merge commit itself always stays on the project's machine). */
  merge: ColumnPlacement,
  /**
   * Per-column overrides keyed by custom `BoardColumnDef.id`. A custom column not listed follows
   * its `countsAs` stage (`implement`, `review`, `test`, `merge`). Absent: none.
   */
  columns: Schema.optionalKey(Schema.Record(Schema.String, ColumnPlacement)),
  /**
   * AFT-629: a merge check placed on its own, keyed by its `merge.checks` entry (`pnpm typecheck`,
   * `affected-unit-tests`, …); a check not listed follows `merge`. Absent: none.
   */
  mergeChecks: Schema.optionalKey(Schema.Record(Schema.String, ColumnPlacement)),
});
export type ProjectPlacement = typeof ProjectPlacement.Type;

/** Whether `columnDefId` has an explicit per-column override in `p.columns`. */
export const hasOwnColumnPlacement = (p: ProjectPlacement, columnDefId: string): boolean =>
  p.columns !== undefined && Object.hasOwn(p.columns, columnDefId);

/** Where a board column runs: its own `p.columns[columnDefId]` override if present, else its stage `p[stage]`. */
export const columnPlacementOf = (
  p: ProjectPlacement,
  stage: PlacementColumn,
  columnDefId?: string | null,
): ColumnPlacement =>
  columnDefId != null && hasOwnColumnPlacement(p, columnDefId) ? p.columns![columnDefId]! : p[stage];

/** AFT-629: where one merge check (its `merge.checks` entry) may run: its own placement, else the Merge column's. */
export const mergeCheckPlacement = (p: ProjectPlacement, configured: string): ColumnPlacement =>
  (p.mergeChecks !== undefined && Object.hasOwn(p.mergeChecks, configured) ? p.mergeChecks[configured] : undefined) ?? p.merge;

/** `board.placement.<projectId>`: the project's placement as JSON (absent: the default). */
export const BOARD_PLACEMENT_KEY_PREFIX = "board.placement";

/** The default: every column on this Mac, nothing required. */
export const DEFAULT_COLUMN_PLACEMENT: ColumnPlacement = { scope: "this-mac", machineIds: [], os: [], needs: [] };

export const defaultProjectPlacement = (projectId: string): ProjectPlacement => ({
  projectId,
  implement: DEFAULT_COLUMN_PLACEMENT,
  review: DEFAULT_COLUMN_PLACEMENT,
  test: DEFAULT_COLUMN_PLACEMENT,
  merge: DEFAULT_COLUMN_PLACEMENT,
});

const decodeColumn = Schema.decodeUnknownOption(ColumnPlacement);

/** A stored placement, each column checked on its own (a broken or missing one: the default). */
export const parseProjectPlacement = (projectId: string, raw: string | undefined): ProjectPlacement => {
  const base = defaultProjectPlacement(projectId);
  if (raw === undefined || raw === "") return base;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return base;
  }
  if (json === null || typeof json !== "object") return base;
  const out: { -readonly [K in PlacementColumn]: ColumnPlacement } = { implement: base.implement, review: base.review, test: base.test, merge: base.merge };
  for (const column of PLACEMENT_COLUMNS) {
    const decoded = decodeColumn((json as Record<string, unknown>)[column]);
    if (decoded._tag === "Some") out[column] = decoded.value;
  }
const FORBIDDEN_MAP_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const NON_RUNNABLE_STAGES = new Set(["backlog", "todo", "done"]);

const safeKey = (key: string, maxLen: number): boolean =>
  key.trim() !== "" && key.length <= maxLen && !FORBIDDEN_MAP_KEYS.has(key);

  // Per-custom-column overrides, checked one by one (a broken one is dropped).
  const rawColumns = (json as Record<string, unknown>).columns;
  const columns: Record<string, ColumnPlacement> = Object.create(null);
  if (rawColumns !== null && typeof rawColumns === "object" && !Array.isArray(rawColumns)) {
    for (const [key, value] of Object.entries(rawColumns).slice(0, COLUMN_PLACEMENTS_MAX)) {
      if (!safeKey(key, COLUMN_PLACEMENT_ID_MAX) || NON_RUNNABLE_STAGES.has(key)) continue;
      const decoded = decodeColumn(value);
      if (decoded._tag === "Some") columns[key] = decoded.value;
    }
  }
  // AFT-629: each merge check's own placement, checked one by one (a broken one is dropped).
  const rawChecks = (json as Record<string, unknown>).mergeChecks;
  const mergeChecks: Record<string, ColumnPlacement> = Object.create(null);
  if (rawChecks !== null && typeof rawChecks === "object" && !Array.isArray(rawChecks)) {
    for (const [key, value] of Object.entries(rawChecks).slice(0, MERGE_CHECK_PLACEMENTS_MAX)) {
      if (!safeKey(key, MERGE_CHECK_KEY_MAX)) continue;
      const decoded = decodeColumn(value);
      if (decoded._tag === "Some") mergeChecks[key] = decoded.value;
    }
  }
  return {
    projectId,
    ...out,
    ...(Object.keys(columns).length === 0 ? {} : { columns }),
    ...(Object.keys(mergeChecks).length === 0 ? {} : { mergeChecks }),
  };
};

/** What is stored: the columns only (the project id is the key's). */
export const projectPlacementText = (p: ProjectPlacement): string =>
  JSON.stringify({
    implement: p.implement,
    review: p.review,
    test: p.test,
    merge: p.merge,
    ...(p.columns === undefined || Object.keys(p.columns).length === 0 ? {} : { columns: p.columns }),
    ...(p.mergeChecks === undefined || Object.keys(p.mergeChecks).length === 0 ? {} : { mergeChecks: p.mergeChecks }),
  });

// ---------------------------------------------------------------- choosing a runner (AFT-629)

export type MergeRunnerChoice =
  | { readonly kind: "this-mac" }
  | { readonly kind: "machine"; readonly machineId: string; readonly name: string }
  /** No machine may run it now: why (ready to show), from each machine's reasons. */
  | { readonly kind: "none"; readonly why: string };

/**
 * AFT-629: the machine one step runs on. `this-mac` placement: this Mac. Otherwise another machine
 * that qualifies comes first (the point is to take the load off this Mac): the one with the most
 * free test slots; this Mac only when no other one qualifies. None qualifies: `none`, with each
 * machine's reasons.
 */
export const chooseRunner = (placement: ColumnPlacement, machines: readonly PlacementCandidate[]): MergeRunnerChoice => {
  const results = machines.map((m) => ({ m, q: qualifyMachine(placement, m) }));
  const others = results
    .filter((r) => r.q.qualifies && !r.m.isThisMac)
    .sort((a, b) => (b.m.capabilities?.testSlots?.free ?? 0) - (a.m.capabilities?.testSlots?.free ?? 0));
  if (placement.scope !== "this-mac" && others.length > 0) return { kind: "machine", machineId: others[0]!.m.id, name: others[0]!.m.name };
  if (results.some((r) => r.q.qualifies && r.m.isThisMac)) return { kind: "this-mac" };
  const why = results.length === 0 ? PLACEMENT_COPY.noneQualifies : results.map((r) => `${r.m.name}: ${r.q.reasons.join(", ")}`).join("; ");
  return { kind: "none", why };
};

// ---------------------------------------------------------------- a merge check on a runner (AFT-629)

/** What a runner answers for `RunMergeCheck`. */
export const RunnerCheckResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("passed"), skipsText: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("failed"), exitCode: Schema.NullOr(Schema.Number), tail: Schema.String, timedOut: Schema.Boolean }),
  /** The runner lacks the commit: the commits it holds (the next ask sends a bundle against them). */
  Schema.Struct({ kind: Schema.Literal("missing"), haves: Schema.Array(Schema.String) }),
  /** The runner could not set the check up (git, the install, its sandbox): never the card's code. */
  Schema.Struct({ kind: Schema.Literal("unavailable"), detail: Schema.String }),
]);
export type RunnerCheckResult = typeof RunnerCheckResult.Type;

/** The bundle a `RunMergeCheck` carries at most (base64 of a git bundle). */
export const MERGE_CHECK_BUNDLE_MAX_BYTES = 90 * 1024 * 1024;

// ---------------------------------------------------------------- matching

/** The machine as the matcher sees it (a `Machine` row and what it last said it can run). */
export interface PlacementCandidate {
  readonly id: string;
  readonly name: string;
  readonly isThisMac: boolean;
  /** Reachable now (its link is up, or it is this Mac). */
  readonly reachable: boolean;
  readonly capabilities: MachineCapabilities | undefined;
}

export interface MachineQualification {
  readonly machineId: string;
  readonly name: string;
  readonly qualifies: boolean;
  /** Why it does not (ready to show); empty when it qualifies. */
  readonly reasons: readonly string[];
}

export const PLACEMENT_COPY = {
  title: "Runner machines",
  note: "Which machines may run each column, and what the column needs. This Mac runs every column unless you choose otherwise.",
  columns: { implement: "Implement", review: "Review", test: "Test", merge: "Merge checks" },
  scopes: { "this-mac": "This Mac only", any: "Any machine that qualifies", chosen: "Chosen machines" },
  oses: { darwin: "macOS", linux: "Linux" },
  needs: { docker: "Docker", xcode: "Xcode", simulator: "iOS simulator", display: "Display", node: "Node" },
  anyOs: "Any OS",
  /** AFT-629: each merge check placed on its own. */
  checks: {
    title: "Each merge check",
    note: "A check placed on its own runs where it says; the others follow Merge checks. The merge itself always stays on this Mac.",
    follow: "Follows Merge checks",
  },
  qualifies: "Qualifies",
  noneQualifies: "No machine meets this. The column cannot run until one does.",
  reasons: {
    notThisMac: "Only this Mac may run this column",
    notChosen: "Not one of the chosen machines",
    unreachable: "Not connected now",
    unknown: "Has not said what it can run yet",
    os: "Runs {os}; needs {wanted}",
    missing: "No {need}",
  },
} as const;

const osName = (os: string): string => (os in PLACEMENT_COPY.oses ? PLACEMENT_COPY.oses[os as RunnerOs] : os);

/** Whether `caps` has `need`. */
export const hasNeed = (caps: MachineCapabilities, need: PlacementNeed): boolean => {
  switch (need) {
    case "docker":
      return caps.docker !== null;
    case "xcode":
      return caps.xcode !== null;
    case "simulator":
      return (caps.simulators ?? 0) > 0;
    case "display":
      return caps.display;
    case "node":
      return caps.node !== null;
  }
};

/** One machine against one column's placement: whether it may run it, and every reason it may not. */
export const qualifyMachine = (placement: ColumnPlacement, m: PlacementCandidate): MachineQualification => {
  const reasons: string[] = [];
  const R = PLACEMENT_COPY.reasons;
  if (placement.scope === "this-mac" && !m.isThisMac) reasons.push(R.notThisMac);
  if (placement.scope === "chosen" && !placement.machineIds.includes(m.id)) reasons.push(R.notChosen);
  if (!m.reachable) reasons.push(R.unreachable);
  const caps = m.capabilities;
  const checksCaps = placement.os.length > 0 || placement.needs.length > 0;
  if (checksCaps && caps === undefined) reasons.push(R.unknown);
  if (caps !== undefined) {
    if (placement.os.length > 0 && !placement.os.some((os) => os === caps.os))
      reasons.push(R.os.replace("{os}", osName(caps.os)).replace("{wanted}", placement.os.map(osName).join(" or ")));
    for (const need of placement.needs) if (!hasNeed(caps, need)) reasons.push(R.missing.replace("{need}", need === "display" ? "display" : PLACEMENT_COPY.needs[need]));
  }
  return { machineId: m.id, name: m.name, qualifies: reasons.length === 0, reasons };
};

/** Every machine against one column's placement (in the order given). */
export const qualifyMachines = (placement: ColumnPlacement, machines: readonly PlacementCandidate[]): MachineQualification[] =>
  machines.map((m) => qualifyMachine(placement, m));

/**
 * Whether any machine could ever run the column, reachable or not: false when the requirement is
 * one no known machine meets (Settings says so). An unreachable machine whose last known
 * capabilities meet it still counts: it qualifies again once it is connected.
 */
export const placementSatisfiable = (placement: ColumnPlacement, machines: readonly PlacementCandidate[]): boolean =>
  machines.some((m) => qualifyMachine(placement, { ...m, reachable: true }).qualifies);

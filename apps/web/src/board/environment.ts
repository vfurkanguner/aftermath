import {
  ENV_NAME_PATTERN,
  ENV_VALUE_MAX_CHARS,
  type LastSetup,
  RESERVED_ENV_NAMES,
  RESERVED_ENV_PREFIX,
  RUNTIME_TOOL_PATTERN,
  RUNTIME_VERSION_PATTERN,
  SETUP_SCRIPT_MAX_CHARS,
} from "@aftermath/contracts";

/*
 * Project environments, the dialog's pure part: the rows being edited, the hints shown before a
 * save (the server stays the judge: it refuses more credential names than these), the
 * `SetEnvironment` patch built from the edits, the last setup run in words, and an
 * `EnvironmentFailed` in words (the refused field named, never a value).
 */

/** The one credential name a project may set, and only as a secret (BYOK). */
export const BYOK_ENV_NAME = "ANTHROPIC_API_KEY";
/** Credential and routing prefixes the agent's env is stripped of (agent-claude's list, in short). */
const CREDENTIAL_PREFIXES: ReadonlyArray<string> = ["CLAUDE_", "ANTHROPIC_", "AWS_", "GOOGLE_", "NODE_", "BUN_"];

export const ENVIRONMENT_COPY = {
  title: "Environment",
  intro:
    "What this project's agents and its setup script run with on this machine: a setup script, pinned runtimes, variables and secrets.",
  loadFailed: "Could not load the environment.",
  scriptLabel: "Setup script",
  scriptHint: "Runs with /bin/sh in the project's folder, not sandboxed. Use it to install tools and dependencies.",
  scriptPlaceholder: "mise use node@$AFTERMATH_RUNTIME_NODE\npnpm install",
  runtimesLabel: "Pinned runtimes",
  runtimesHint: "The setup script gets each as AFTERMATH_RUNTIME_<TOOL> (node 22: AFTERMATH_RUNTIME_NODE=22). Agents do not.",
  toolPlaceholder: "node",
  versionPlaceholder: "22",
  addRuntime: "Add runtime",
  varsLabel: "Variables",
  varsHint: "Plain config, readable by agents in this project and people you share it with. Put keys and tokens in Secrets.",
  namePlaceholder: "NAME",
  valuePlaceholder: "value",
  addVar: "Add variable",
  remove: "Remove",
  save: "Save",
  saved: "Saved.",
  secretsLabel: "Secrets",
  secretsHint:
    "Stored sealed on this machine. Never in an agent's env or its board jobs: only the setup script, the Test stage and merge checks get them, with each secret masked in what they print, as is and URL-encoded or base64-encoded, and in the report files the Test stage keeps. Files the setup script or a merge check writes are not masked, nor a part of a secret or another encoding of it. Your Anthropic API key runs your agents and is hidden from their commands.",
  secretsEmpty: "No secrets.",
  byokHint: "Your own Anthropic API key (billed to you).",
  secretSet: "Set",
  secretReplace: "Replace",
  secretRemove: "Remove",
  secretCancel: "Cancel",
  secretValuePlaceholder: "New value",
  secretNamePlaceholder: "NAME",
  secretSaved: "Secret saved.",
  secretRemoved: "Secret removed.",
  runSetup: "Run setup",
  running: "Running setup…",
  runNeedsSave: "Save your changes first: Run setup uses the saved script.",
  runNeedsScript: "Add a setup script and save it first.",
  lastSetup: "Last setup",
  neverRun: "Setup has not run yet.",
  output: "Output (last 4 KB)",
} as const;

/** An editable name/value row (a runtime is tool/version). */
export interface EnvRow {
  readonly name: string;
  readonly value: string;
}

/** A stored record as rows, by name. */
export const rowsOf = (record: Readonly<Record<string, string>>): EnvRow[] =>
  Object.entries(record)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => ({ name, value }));

/** Rows as a record: names trimmed, rows left blank dropped (a later duplicate wins). */
export const recordOf = (rows: ReadonlyArray<EnvRow>, trimValues = false): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const name = row.name.trim();
    const value = trimValues ? row.value.trim() : row.value;
    if (name === "" && value === "") continue;
    out[name] = value;
  }
  return out;
};

/** Why a variable or secret name will be refused, or `null`. */
export const envNameHint = (rawName: string, kind: "var" | "secret"): string | null => {
  const name = rawName.trim();
  if (name === "") return "Add a name.";
  if (!ENV_NAME_PATTERN.test(name)) return "Letters, digits and _, not starting with a digit.";
  if (RESERVED_ENV_NAMES.includes(name)) return `${name} is the shell's own.`;
  if (name.startsWith(RESERVED_ENV_PREFIX)) return `${RESERVED_ENV_PREFIX} names are Aftermath's own.`;
  if (name === BYOK_ENV_NAME) return kind === "secret" ? null : "An API key is a secret: add it under Secrets.";
  if (CREDENTIAL_PREFIXES.some((prefix) => name.startsWith(prefix))) return "Credential names never reach agents.";
  return null;
};

export const valueHint = (value: string): string | null =>
  value.length > ENV_VALUE_MAX_CHARS ? "Too long." : value.includes("\0") ? "Holds a NUL character." : null;

export const runtimeHint = (row: EnvRow): string | null => {
  const tool = row.name.trim();
  const version = row.value.trim();
  if (tool === "" && version === "") return null;
  if (!RUNTIME_TOOL_PATTERN.test(tool)) return "A tool name: lowercase letters, digits, - and _.";
  if (!RUNTIME_VERSION_PATTERN.test(version)) return "A version, such as 22, 3.12 or lts.";
  return null;
};

export const setupScriptHint = (script: string): string | null =>
  script.length > SETUP_SCRIPT_MAX_CHARS ? "The setup script is too long." : script.includes("\0") ? "The setup script holds a NUL character." : null;

/** Each variable row's hint (`null`: fine), duplicates and names already used by a secret included. */
export const varRowHints = (rows: ReadonlyArray<EnvRow>, secretNames: ReadonlyArray<string>): Array<string | null> => {
  const counts = countNames(rows);
  return rows.map((row) => {
    if (row.name.trim() === "" && row.value === "") return null;
    const name = row.name.trim();
    return (
      envNameHint(name, "var") ??
      valueHint(row.value) ??
      ((counts.get(name) ?? 0) > 1 ? "Listed twice." : null) ??
      (secretNames.includes(name) ? "Already a secret." : null)
    );
  });
};

export const runtimeRowHints = (rows: ReadonlyArray<EnvRow>): Array<string | null> => {
  const counts = countNames(rows);
  return rows.map((row) => runtimeHint(row) ?? ((counts.get(row.name.trim()) ?? 0) > 1 ? "Listed twice." : null));
};

/** Why a new secret cannot be set yet, or `null`. */
export const newSecretHint = (name: string, value: string, varNames: ReadonlyArray<string>): string | null =>
  envNameHint(name, "secret") ??
  (value === "" ? "Add a value." : valueHint(value)) ??
  (varNames.includes(name.trim()) ? "Already a variable." : null);

const countNames = (rows: ReadonlyArray<EnvRow>): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const name = row.name.trim();
    if (name !== "") counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
};

const sameRecord = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && b[k] === a[k]);
};

/** The saved parts the main Save button edits. */
export interface EnvironmentForm {
  readonly setupScript: string;
  readonly runtimes: ReadonlyArray<EnvRow>;
  readonly vars: ReadonlyArray<EnvRow>;
}

export interface EnvironmentPatch {
  setupScript?: string;
  runtimes?: Record<string, string>;
  vars?: Record<string, string>;
  secrets?: Record<string, string | null>;
}

/** Only what changed from `stored`: `{}` when nothing did. Secrets are patched on their own. */
export const environmentPatch = (
  stored: { readonly setupScript: string; readonly runtimes: Readonly<Record<string, string>>; readonly vars: Readonly<Record<string, string>> },
  form: EnvironmentForm,
): EnvironmentPatch => {
  const patch: EnvironmentPatch = {};
  if (form.setupScript !== stored.setupScript) patch.setupScript = form.setupScript;
  const runtimes = recordOf(form.runtimes, true);
  if (!sameRecord(runtimes, stored.runtimes)) patch.runtimes = runtimes;
  const vars = recordOf(form.vars);
  if (!sameRecord(vars, stored.vars)) patch.vars = vars;
  return patch;
};

export const isEmptyPatch = (patch: EnvironmentPatch): boolean => Object.keys(patch).length === 0;

/** The first hint that keeps the form from saving, or `null`. */
export const formHint = (form: EnvironmentForm, secretNames: ReadonlyArray<string>): string | null =>
  setupScriptHint(form.setupScript) ??
  runtimeRowHints(form.runtimes).find((h) => h !== null) ??
  varRowHints(form.vars, secretNames).find((h) => h !== null) ??
  null;

/** `1.2 s`, `45 s`, `3 min 5 s`. */
export const formatDuration = (ms: number): string => {
  if (ms < 1000) return "under 1 s";
  if (ms < 10_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  const rest = s % 60;
  return rest === 0 ? `${min} min` : `${min} min ${rest} s`;
};

export interface LastSetupView {
  readonly status: string;
  readonly ok: boolean;
  /** "Finished <time>, took <duration>". */
  readonly when: string;
  readonly output: string;
}

/** The last setup run in words; `formatTime` turns its epoch ms into the reader's clock. */
export const lastSetupView = (
  last: LastSetup,
  formatTime: (ms: number) => string = (ms) => new Date(ms).toLocaleString(),
): LastSetupView => {
  const ok = !last.timedOut && last.exitCode === 0;
  const status = last.timedOut
    ? "Timed out"
    : last.exitCode === null
      ? "Stopped before it finished"
      : last.exitCode === 0
        ? "Succeeded"
        : `Failed with exit code ${last.exitCode}`;
  return { status, ok, when: `Finished ${formatTime(last.finishedAt)}, took ${formatDuration(last.durationMs)}`, output: last.outputTail };
};

/** A refused field's `detail` (`setupScript`, `runtimes.node`, `vars.FOO`, `secrets`…) in words. */
export const fieldLabel = (detail: string): string => {
  const dot = detail.indexOf(".");
  const part = dot === -1 ? detail : detail.slice(0, dot);
  const name = dot === -1 ? null : detail.slice(dot + 1);
  switch (part) {
    case "setupScript":
      return "the setup script";
    case "runtimes":
      return name === null ? "the runtimes (too many)" : `the runtime ${name}`;
    case "vars":
      return name === null ? "the variables (too many)" : `the variable ${name}`;
    case "secrets":
      return name === null ? "the secrets (too many)" : `the secret ${name}`;
    default:
      return detail;
  }
};

/**
 * An `EnvironmentFailed` in words, or `null` when `error` is something else (the caller falls back
 * to its own copy). `during` "run": an empty setup script is refused as `setupScript`.
 */
export const environmentErrorCopy = (error: unknown, during: "save" | "run" = "save"): string | null => {
  if (typeof error !== "object" || error === null || !("_tag" in error) || error._tag !== "EnvironmentFailed") return null;
  const reason = "reason" in error ? error.reason : undefined;
  const detail = "detail" in error && typeof error.detail === "string" ? error.detail : undefined;
  switch (reason) {
    case "invalid":
      if (during === "run" && detail === "setupScript") return ENVIRONMENT_COPY.runNeedsScript;
      return detail === undefined ? "Not saved: something was refused." : `Not saved: ${fieldLabel(detail)} is not allowed.`;
    case "unavailable":
      return "This machine has no data key, so it cannot store secrets.";
    case "running":
      return "Setup is already running.";
    case "not-found":
      return "This project is not on this machine any more.";
    case "db":
      return "Could not read or save the environment. Try again.";
    default:
      return null;
  }
};

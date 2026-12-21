/*
 * AFT-593: main's health is known before Merge. The merge queue runs the project's static merge
 * checks (typecheck first, then lint: never the test suites) on main's head when main moves and at
 * board start, and records the result here, per project. A card whose run starts (implement, fix,
 * Review, Test) while main is red gets a "main is red" line on its activity naming the failing
 * errors (file:line and message, parsed from tsc/eslint-style output), and the merge queue's
 * notes (a red-main hold, a failed check) list those errors too, not only the output's tail.
 *
 * The record lives in memory: it is rebuilt at board start (the queue's boot pass checks main).
 */

/** One error line of a check's output: where, and what. */
export interface CheckError {
  readonly file: string;
  readonly line: number;
  readonly column?: number;
  readonly message: string;
  /** The tool's code or rule (TS2322, no-unused-vars), when it printed one. */
  readonly code?: string;
}

/** Main's health at a commit: green (every static check passed) or red (the first failing check). */
export type MainHealth =
  | { readonly projectId: string; readonly sha: string; readonly state: "green"; readonly at: number }
  | {
      readonly projectId: string;
      readonly sha: string;
      readonly state: "red";
      /** The failing check's label (its command, as the merge badge names it). */
      readonly check: string;
      readonly exitCode: number | null;
      readonly errors: ReadonlyArray<CheckError>;
      readonly at: number;
    };

// ---------------------------------------------------------------------------------------------
// Which merge checks judge main.
// ---------------------------------------------------------------------------------------------

const TYPECHECK = /(?:^|[\s:/])(?:typecheck|type-check|check-types|tsc|vue-tsc|svelte-check)(?=$|[\s:])/i;
const LINT = /(?:^|[\s:/])(?:lint|eslint|oxlint|biome)(?=$|[\s:])/i;

/** Whether a check command is a static check (typecheck or lint): cheap enough to run on every main move. */
export const isStaticCheck = (command: string): boolean => TYPECHECK.test(command) || LINT.test(command);

/**
 * The checks that judge main's health, in order: the typechecks first, then the linters (each
 * group in its configured order). Test suites, builds and packaging are left to the merge.
 */
export const mainHealthChecks = <C extends { readonly command: string; readonly skip?: string }>(checks: ReadonlyArray<C>): ReadonlyArray<C> => {
  const runnable = checks.filter((c) => c.skip === undefined && c.command !== "");
  return [...runnable.filter((c) => TYPECHECK.test(c.command)), ...runnable.filter((c) => !TYPECHECK.test(c.command) && LINT.test(c.command))];
};

// ---------------------------------------------------------------------------------------------
// Parsing tsc/eslint-style output.
// ---------------------------------------------------------------------------------------------

// ANSI escapes are control characters.
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
/** A source path: no spaces, colons or parentheses, with an extension. */
const FILE = String.raw`([^\s:()[\]]+\.[A-Za-z][A-Za-z0-9]*)`;
/** tsc (plain): `src/a.ts(12,5): error TS2322: Type …`. */
const TSC_PLAIN = new RegExp(String.raw`${FILE}\((\d+),(\d+)\):\s*error\s+(TS\d+)\s*:\s*(.+)$`);
/** tsc (pretty): `src/a.ts:12:5 - error TS2322: Type …`. */
const TSC_PRETTY = new RegExp(String.raw`${FILE}:(\d+):(\d+)\s+-\s+error\s+(TS\d+)\s*:\s*(.+)$`);
/** Generic compiler/linter: `src/a.ts:12:5: error: message` (or `error message`). */
const GENERIC = new RegExp(String.raw`${FILE}:(\d+)(?::(\d+))?:?\s+error\b[:\s]\s*(.+)$`, "i");
/** eslint (unix): `/abs/src/a.ts:12:5: message [Error/rule]`. */
const ESLINT_UNIX = new RegExp(String.raw`${FILE}:(\d+):(\d+):\s*(.+?)\s*\[Error(?:/([^\]]+))?\]\s*$`);
/** eslint (compact): `/abs/src/a.ts: line 12, col 5, Error - message (rule)`. */
const ESLINT_COMPACT = new RegExp(String.raw`${FILE}: line (\d+), col (\d+), Error - (.+?)(?:\s+\(([^()]+)\))?\s*$`);
/** eslint (stylish): a file's header line… */
const STYLISH_FILE = new RegExp(String.raw`^\s*${FILE}\s*$`);
/** …then its problems: `  12:5  error  message  rule`. */
const STYLISH_ROW = /^\s+(\d+):(\d+)\s+error\s+(.+?)(?:\s{2,}(\S+))?\s*$/;
/** oxlint / biome (rich): `  × rule: message` then `  ╭─[src/a.ts:12:5]`. */
const RICH_MESSAGE = /^\s*[×✖]\s+(.+)$/;
const RICH_AT = new RegExp(String.raw`[╭┌]─+\[${FILE}:(\d+):(\d+)\]`);

/** The error lines of a check's output (tsc and eslint formats; others yield none), each once, in order. */
export const parseCheckErrors = (output: string): ReadonlyArray<CheckError> => {
  const out: CheckError[] = [];
  const seen = new Set<string>();
  const push = (e: CheckError) => {
    const key = `${e.file}:${e.line}:${e.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(e);
  };
  const withCode = (base: Omit<CheckError, "code">, code: string | undefined): CheckError =>
    code === undefined || code === "" ? base : { ...base, code };
  let stylishFile: string | null = null;
  let richMessage: string | null = null;
  for (const raw of output.replace(ANSI, "").split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    let m: RegExpExecArray | null;
    if ((m = TSC_PLAIN.exec(line)) !== null || (m = TSC_PRETTY.exec(line)) !== null) {
      push(withCode({ file: m[1]!, line: Number(m[2]), column: Number(m[3]), message: m[5]!.trim() }, m[4]));
      continue;
    }
    if ((m = ESLINT_UNIX.exec(line)) !== null) {
      push(withCode({ file: m[1]!, line: Number(m[2]), column: Number(m[3]), message: m[4]!.trim() }, m[5]));
      continue;
    }
    if ((m = ESLINT_COMPACT.exec(line)) !== null) {
      push(withCode({ file: m[1]!, line: Number(m[2]), column: Number(m[3]), message: m[4]!.trim() }, m[5]));
      continue;
    }
    if ((m = GENERIC.exec(line)) !== null) {
      const base = { file: m[1]!, line: Number(m[2]), message: m[4]!.trim() };
      push(m[3] === undefined ? base : { ...base, column: Number(m[3]) });
      continue;
    }
    if ((m = RICH_MESSAGE.exec(line)) !== null) {
      richMessage = m[1]!.trim();
      continue;
    }
    if ((m = RICH_AT.exec(line)) !== null) {
      if (richMessage !== null) {
        const rule = /^([\w@/-]+\([\w@/-]+\)|[\w@/-]+):\s+(.+)$/.exec(richMessage);
        push(
          withCode(
            { file: m[1]!, line: Number(m[2]), column: Number(m[3]), message: rule === null ? richMessage : rule[2]! },
            rule === null ? undefined : rule[1],
          ),
        );
        richMessage = null;
      }
      continue;
    }
    if ((m = STYLISH_FILE.exec(line)) !== null) {
      stylishFile = m[1]!;
      continue;
    }
    if (stylishFile !== null && (m = STYLISH_ROW.exec(line)) !== null) {
      push(withCode({ file: stylishFile, line: Number(m[1]), column: Number(m[2]), message: m[3]!.trim() }, m[4]));
      continue;
    }
    if (line.trim() === "") stylishFile = null;
  }
  return out;
};

// ---------------------------------------------------------------------------------------------
// Copy.
// ---------------------------------------------------------------------------------------------

/** At most this many errors are listed in a note; the rest are counted. */
export const ERRORS_LISTED = 10;
const MESSAGE_MAX = 200;

const clip = (text: string) => (text.length <= MESSAGE_MAX ? text : `${text.slice(0, MESSAGE_MAX - 1)}…`);

/** One error as listed: `src/a.ts:12 TS2322: Type …`. */
export const errorLine = (e: CheckError): string => `${e.file}:${e.line}${e.code === undefined ? "" : ` ${e.code}`}: ${clip(e.message)}`;

/** The errors as a list (`- src/a.ts:12 …`), at most `max`, then how many more. Empty: "". */
export const errorList = (errors: ReadonlyArray<CheckError>, max: number = ERRORS_LISTED): string => {
  if (errors.length === 0) return "";
  const shown = errors.slice(0, max).map((e) => `- ${errorLine(e)}`);
  if (errors.length > max) shown.push(`- … and ${errors.length - max} more`);
  return shown.join("\n");
};

/** The "main is red" notice a card gets when its run starts on a red main (exact copy). */
export const mainRedNotice = (h: Extract<MainHealth, { state: "red" }>): string => {
  const head = `Main is red at ${h.sha.slice(0, 12)}: ${h.check} fails on main`;
  if (h.errors.length === 0) return `${head}${h.exitCode === null ? "" : ` (exit ${h.exitCode})`}; no error line could be read from its output`;
  return `${head} (${h.errors.length} ${h.errors.length === 1 ? "error" : "errors"}), not this card's change:\n${errorList(h.errors)}`;
};

// ---------------------------------------------------------------------------------------------
// The record.
// ---------------------------------------------------------------------------------------------

const health = new Map<string, MainHealth>();

/** Records main's health for its project (replacing the one before). */
export const recordMainHealth = (h: MainHealth): void => {
  health.set(h.projectId, h);
  heads.set(h.projectId, h.sha);
};

/** The project's main health as last checked, or null when it is not known (yet). */
export const mainHealthOf = (projectId: string): MainHealth | null => health.get(projectId) ?? null;

/** The red record of the project at `sha` for `check` (any check when omitted), else null. */
export const redAt = (projectId: string, sha: string, check?: string): Extract<MainHealth, { state: "red" }> | null => {
  const h = health.get(projectId);
  if (h === undefined || h.state !== "red" || h.sha !== sha) return null;
  return check === undefined || h.check === check ? h : null;
};

/** AFT-613: main's head as last read by the queue, per project (it may be ahead of the record). */
const heads = new Map<string, string>();

/** AFT-613: main's head as the queue read it now, before judging it (the record may be older). */
export const noteMainHead = (projectId: string, sha: string): void => {
  heads.set(projectId, sha);
};

/** Cards already told main is red at a commit, per run kind (bounded): one notice each. */
const told = new Set<string>();
const TOLD_MAX = 512;

/**
 * The notice for a card's run starting now, or null: main is not known to be red, main has moved
 * past the red record (its new head not judged yet, or not judgeable: AFT-613), or this card was
 * already told for this main commit and this kind of run.
 */
export const startNotice = (projectId: string, cardId: string, kind: string): string | null => {
  const h = health.get(projectId);
  if (h === undefined || h.state !== "red") return null;
  const head = heads.get(projectId);
  if (head !== undefined && head !== h.sha) return null;
  const key = `${cardId}\0${h.sha}\0${kind}`;
  if (told.has(key)) return null;
  if (told.size >= TOLD_MAX) {
    const oldest = told.values().next();
    if (oldest.done !== true) told.delete(oldest.value);
  }
  told.add(key);
  return mainRedNotice(h);
};

/** TEST seam: forgets every record and notice. */
export const clearMainHealth = (): void => {
  health.clear();
  heads.clear();
  told.clear();
};

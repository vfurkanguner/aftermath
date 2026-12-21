import { SANDBOX_SKIP_MARKER, type SandboxSkips, TEST_SKIPS_KEPT_MAX, TITLE_MAX, type TestSkip } from "@aftermath/contracts";
import { isGeneratedPath } from "../git/generated-paths.js";
import { isTestPath } from "./test-paths.js";

/*
 * Harness-caused failures: every failure that would send a card back is classified once, from exit
 * codes and error shapes (never a model), as
 * - `card`: the card's code is at fault (review findings, a real test failure, a real secret);
 * - `harness`: the check could not do its job (it could not be spawned or exec'd, a tool is
 *   missing, the sandbox denied it, the check itself timed out, a gate tripped on generated
 *   output);
 * - `transient`: the network or a rate limit (agent runs: C1's `failure-class.ts` retries them).
 * Only `card` spends an automatic round. Pure: no I/O.
 */

export type FailureOrigin = "card" | "harness" | "transient";

/** Why a non-`card` failure happened, as a stable key (the "identical failure" test compares them). */
export const HARNESS_REASONS = [
  "check-timeout",
  "missing-tool",
  "not-executable",
  "spawn-error",
  "sandbox-denied",
  "permission-denied",
  "network",
  "deps-install",
  "gate-on-generated-output",
  "time-budget",
  "hung",
  // AFT-564: the project's worktree setup command failed in a card's new worktree.
  "worktree-setup",
  // AFT-605: the host slept during a Test run (`host-sleep.ts`).
  "host-sleep",
  // AFT-628: the runner machine could not run the suite (lost link, no slot, a tree it could not prepare).
  "runner",
  // AFT-629 / AFT-630: the runner machine running a merge check or card run went away (its link dropped) or refused it.
  "runner-lost",
  "runner-unavailable",
] as const;
export type HarnessReason = (typeof HARNESS_REASONS)[number];

/** What each key means, for the card and the "Harness: …" card's title. */
export const HARNESS_REASON_COPY: Readonly<Record<HarnessReason, string>> = {
  "check-timeout": "the check timed out",
  "missing-tool": "a tool the check needs is missing",
  "not-executable": "a command the check runs is not executable",
  "spawn-error": "the check could not be started",
  "sandbox-denied": "the sandbox denied the check",
  "permission-denied": "the check was denied permission",
  network: "the network failed",
  "deps-install": "the harness could not install the dependencies",
  "gate-on-generated-output": "the secret gate tripped on generated output",
  "time-budget": "the run ran out of its time budget",
  hung: "the test runner hung (no output, no CPU use)",
  "worktree-setup": "the worktree setup command failed",
  "host-sleep": "the computer slept during the test run",
  runner: "the runner machine could not run the suite",
  "runner-lost": "the runner machine was lost during the check",
  "runner-unavailable": "the runner machine could not run the check",
};

export type Classified =
  | { readonly origin: "card" }
  | {
      readonly origin: "harness" | "transient";
      readonly reason: HarnessReason;
      /** The raw line that says so (clipped), or the check's own words. */
      readonly detail: string;
    };

/** How many identical harness failures in a row stop the card and open a "Harness: …" card. */
export const HARNESS_REPEAT_LIMIT = 2;
const DETAIL_MAX = 300;

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

// Every shape is a whole token or the shell's / OS's own phrase: never a bare `denied` or `ENOENT`
// (a card's test reading a missing file is the card's failure).
const MISSING_TOOL = [/\bcommand not found\b/, /^(?:\S*sh|env): (?:\d+: )?\S+: not found$/m];
const SPAWN_ERROR = [/\bspawn \S+ (?:ENOENT|EACCES|EPERM)\b/];
// Linux (Cloud 1): bubblewrap's own refusals (`bwrap: …`) and a write under its read-only bind (`EROFS`).
const SANDBOX_DENIED = [/^sandbox-exec: /m, /^bwrap: /m, /\bdeny\(\d+\)/, /\bOperation not permitted\b/, /\bEPERM\b/, /\bEROFS\b/, /\bRead-only file system\b/];
const PERMISSION_DENIED = [/\bEACCES\b/, /\bPermission denied\b/];
// Not `ECONNREFUSED`: a card's own server that does not start refuses connections.
const NETWORK = [/\b(?:ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b/, /\bsocket hang up\b/, /\b429 Too Many Requests\b/];
/**
 * The test runner (or the compiler) reported a failure of its own: a `FAIL` line, "N failed" /
 * "N failing", an assertion error, a type error. The tests ran, so the card's code decides.
 */
const RUNNER_FAILED = [
  /^FAIL\s/,
  /\b[1-9]\d* (?:failed|failing)\b/,
  /\bAssertionError\b/,
  /\berror TS\d+:/,
];

/** The first line of `text` one of `patterns` matches (clipped), or null. */
const lineMatching = (text: string, patterns: ReadonlyArray<RegExp>): string | null => {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line !== "" && patterns.some((p) => p.test(line))) return clip(line, DETAIL_MAX);
  }
  // A pattern anchored over several lines (`^…$` with `m`) already tested per line above.
  return null;
};

/** A merge check's failed run, as `runCheck` reports it. */
export interface CheckFailure {
  readonly label: string;
  readonly exitCode: number | null;
  readonly tail: string;
  readonly timedOut: boolean;
}

/**
 * A failed merge check's class. In order: the check's own timeout; exit 127 (a missing tool),
 * exit 126 (not executable), no exit code with a spawn error: the check never ran. Then a failure
 * the runner itself reported (`RUNNER_FAILED`) is the card's, whatever else the output says (a
 * card's test may spawn a missing binary, hit EACCES on its own files, or print an unrelated EPERM
 * warning). Only with no runner failure: a shell's "not found" (a missing tool); a spawn error; a
 * sandbox denial; a permission error; a network error (transient); else the card's.
 */
export const classifyCheckFailure = (f: CheckFailure): Classified => {
  const harness = (reason: HarnessReason, detail: string): Classified => ({ origin: "harness", reason, detail });
  if (f.timedOut) return harness("check-timeout", `${f.label} timed out`);
  const missing = lineMatching(f.tail, MISSING_TOOL);
  const spawn = lineMatching(f.tail, SPAWN_ERROR);
  // The exit code says the check itself never ran: the shell found no command (127), could not
  // exec it (126), or the process never started (no exit code, a spawn error).
  if (f.exitCode === 127) return harness("missing-tool", missing ?? `${f.label} exited 127`);
  if (f.exitCode === 126) return harness("not-executable", lineMatching(f.tail, PERMISSION_DENIED) ?? `${f.label} exited 126`);
  if (f.exitCode === null && spawn !== null) return harness("spawn-error", spawn);
  // The runner reported a failure: the tests ran, so the card's code decides (its own code may
  // spawn a missing binary, or a test may assert on a shell's "command not found").
  if (lineMatching(f.tail, RUNNER_FAILED) !== null) return { origin: "card" };
  if (missing !== null) return harness("missing-tool", missing);
  if (spawn !== null) return harness("spawn-error", spawn);
  const sandbox = lineMatching(f.tail, SANDBOX_DENIED);
  if (sandbox !== null) return harness("sandbox-denied", sandbox);
  const permission = lineMatching(f.tail, PERMISSION_DENIED);
  if (permission !== null) return harness("permission-denied", permission);
  const network = lineMatching(f.tail, NETWORK);
  if (network !== null) return { origin: "transient", reason: "network", detail: network };
  return { origin: "card" };
};

/**
 * AFT-580: a name lookup or route failing inside the merge check's sandbox. The project's own
 * checks run offline after the harness installed the dependencies, so a check that reaches for the
 * network is trying to download something (`npx` fetching a bin the repo lacks): no retry clears
 * it. Not `ECONNRESET` / `ETIMEDOUT` (a connection that was made: still transient).
 */
const DOWNLOAD_ATTEMPT = [/\b(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH)\b/, /\bnetwork is unreachable\b/i];

/**
 * The line that says a sandboxed merge check tried to download something, or null: never when the
 * check never ran or the runner reported a failure of its own (`classifyCheckFailure`'s order: the
 * card's test may resolve a host itself).
 */
export const downloadAttemptLine = (f: CheckFailure): string | null => {
  if (f.timedOut || f.exitCode === 127 || f.exitCode === 126) return null;
  if (lineMatching(f.tail, RUNNER_FAILED) !== null) return null;
  return lineMatching(f.tail, DOWNLOAD_ATTEMPT);
};

/** AFT-580: the owner's reason for a merge check that tried to download (`downloadAttemptLine`). */
export const downloadAttemptReason = (label: string, command: string, line: string): string =>
  `${label}: the merge check tried to download something: ${command} (${line})`;

/** The key two failures must share to be "identical": where (the check) and why. */
export const harnessKey = (where: string, reason: HarnessReason): string => `${where}: ${reason}`;

/** The one Todo card a repeated harness failure opens (or updates): "Harness: <reason>". */
export const harnessCardTitle = (where: string, reason: HarnessReason): string =>
  clip(`Harness: ${where} — ${HARNESS_REASON_COPY[reason]}`, TITLE_MAX);

/** What a repeated harness failure's card is about (`sameSubjectCard`): where, and why. */
export const harnessCardSubject = (where: string, reason: HarnessReason): string => `${where} ${HARNESS_REASON_COPY[reason]}`;

/** Words that say nothing about a subject. */
const FILLER = new Set([
  "the", "and", "for", "not", "was", "are", "did", "its", "with", "from", "into", "that", "this", "else", "something",
  "harness", "agent", "agents", "report", "reports", "reported", "card", "cards", "fix", "fixed",
]);

/** A subject's words: lower case, parentheses dropped, filler and words under 3 letters left out. */
export const subjectWords = (text: string): ReadonlySet<string> =>
  new Set(
    text
      .toLowerCase()
      .replace(/^\s*harness\s*:/, " ")
      .replace(/\([^)]*\)/g, " ")
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !FILLER.has(w)),
  );

/**
 * AFT-614: a word that ties a card's title to the harness rather than to the product: a kind's copy
 * alone ("the network failed") also fits a product card ("Show an offline banner when the network
 * failed"), whose Done would then count as the harness's fix.
 */
const HARNESS_MARKER = /\b(?:harness|sandbox(?:es|ed)?|agents?|worktrees?|runners?|aftermath)\b/i;

/**
 * AFT-606: the open card a harness card would duplicate (BRO-23 duplicated the owner's own
 * BRO-22), never `reporterId` (the card that failed or reported):
 * - `exact`: an open card titled exactly `title` (the harness card itself, or one the owner
 *   titled so): it gets the evidence in its description, as before.
 * - `similar`: else a card waiting in Backlog or To do that never ran (no chat), not archived, not
 *   a goal, whose title holds every word of `subject` (at least two) and a word that names the
 *   harness side (`HARNESS_MARKER`: sandbox, agent, worktree...). Its brief is the owner's:
 *   the harness never edits it, it only adds the evidence to its activity (`openHarnessCard`). A
 *   card being worked on is never matched: its brief is what an agent works from.
 * Undefined when there is none.
 */
export const sameSubjectCard = <
  C extends {
    readonly id: string;
    readonly title: string;
    readonly column: string;
    readonly attention: string | null;
    readonly kind?: string | null;
    readonly threadId?: string | null;
  },
>(
  cards: ReadonlyArray<C>,
  title: string,
  subject: string,
  reporterId: string,
): { readonly card: C; readonly match: "exact" | "similar" } | undefined => {
  const open = cards.filter(
    (c) => c.id !== reporterId && c.column !== "done" && !(c.column === "backlog" && c.attention === "cancelled") && c.kind !== "goal",
  );
  const exact = open.find((c) => c.title === title);
  if (exact !== undefined) return { card: exact, match: "exact" };
  const words = subjectWords(subject);
  if (words.size < 2) return undefined;
  const similar = open.find((c) => {
    if ((c.column !== "backlog" && c.column !== "todo") || (c.threadId ?? null) !== null) return false;
    if (!HARNESS_MARKER.test(c.title)) return false;
    const own = subjectWords(c.title);
    return [...words].every((w) => own.has(w));
  });
  return similar === undefined ? undefined : { card: similar, match: "similar" };
};

/**
 * The marker line a `similar` card gets once (its activity), naming the harness subject it tracks:
 * when it reaches Done, reports from older builds count as fixed (`builtBeforeLastFix`).
 */
export const tracksHarnessLine = (title: string): string => `Tracks the harness's “${title}” (its evidence is added here)`;

/** The evidence a `similar` card gets as one activity line, once per reporting card (its id leads). */
export const harnessEvidencePrefix = (cardId: string): string => `Harness evidence (${cardId}): `;
export const harnessEvidenceLine = (cardId: string, evidence: string): string =>
  `${harnessEvidencePrefix(cardId)}${evidence.replace(/\s+/g, " ").trim()}`;

/** The stuck card's message: the raw reason, and what happens next. */
export const harnessErrorCopy = (p: {
  readonly where: string;
  readonly reason: HarnessReason;
  readonly detail: string;
  /** The "Harness: …" card's title once the card stopped; null: not stopped. */
  readonly stoppedFor: string | null;
  /** Something tries the step again by itself (the merge queue); false: it waits for the owner. */
  readonly retried: boolean;
}): string => {
  const head = `${p.where}: ${HARNESS_REASON_COPY[p.reason]} (not the card's code; no automatic round spent). ${p.detail}`;
  if (p.stoppedFor !== null) {
    return `${head} Stopped after ${HARNESS_REPEAT_LIMIT} identical failures: see the card “${p.stoppedFor}”.`;
  }
  return p.retried ? `${head} It is tried once more.` : `${head} Nothing retries it by itself: retry once the harness is fixed.`;
};

/** Card activity of a harness failure (exact copy). */
export const harnessFailureLine = (where: string, reason: HarnessReason, stopped: boolean, retried: boolean): string =>
  `Harness error (${where}: ${HARNESS_REASON_COPY[reason]}) → ${
    stopped ? "stopped, harness card opened" : retried ? "no round spent, tried again" : "no round spent, waiting for the owner"
  }`;

/** The evidence one stuck card adds to the "Harness: …" card's description. */
export const harnessEvidence = (p: {
  readonly cardTitle: string;
  readonly cardId: string;
  readonly where: string;
  readonly reason: HarnessReason;
  readonly detail: string;
  readonly at: string;
}): string =>
  [
    `- Card “${p.cardTitle}” (${p.cardId}), ${p.at}`,
    `  ${p.where}: ${HARNESS_REASON_COPY[p.reason]}, ${HARNESS_REPEAT_LIMIT} times in a row.`,
    `  Raw reason: ${p.detail.replace(/\s+/g, " ")}`,
  ].join("\n");

/** The "Harness: …" card's description when it is first opened. */
export const harnessCardDescription = (where: string, reason: HarnessReason, evidence: string): string =>
  [
    `The harness, not the cards' code, keeps failing: ${where}: ${HARNESS_REASON_COPY[reason]}.`,
    "Each card below stopped after the same failure twice (no automatic round was spent). Fix the harness (the check, its sandbox or its tools), then move the stuck cards on.",
    "",
    "Stuck cards:",
    evidence,
  ].join("\n");

/**
 * The description after one more stuck card: its evidence appended, once per card (the card id
 * already listed: unchanged). Null: nothing to change.
 */
export const harnessCardWithEvidence = (description: string, cardId: string, evidence: string): string | null =>
  description.includes(`(${cardId})`) ? null : `${description.replace(/\n+$/, "")}\n${evidence}`;

/**
 * What a harness failure does to the card's streak: the count after it (an identical key adds one,
 * any other starts at 1) and whether the card stops (`HARNESS_REPEAT_LIMIT` reached).
 */
export const harnessStreak = (p: {
  readonly lastKey: string | null;
  readonly lastCount: number;
  readonly key: string;
}): { readonly count: number; readonly stop: boolean } => {
  const count = p.lastKey === p.key ? p.lastCount + 1 : 1;
  return { count, stop: count >= HARNESS_REPEAT_LIMIT };
};

// ---------------------------------------------------------------- the secret gate

/**
 * A secret hit in a test file that is plainly a fixture: `fake` (the value itself says so: an
 * `EXAMPLE`/`fake`/`dummy`/`placeholder` word, a long run of one character, `xxxxxx`) or `runtime` (the
 * line builds it: concatenation, a template, `.repeat(`, `.join(`). It still blocks: only the fix
 * run's instruction changes.
 */
export type SecretFixture = "fake" | "runtime";

// Never `test`: a provider's real test-mode key (`sk_test_…`) is a credential, not a fixture.
const FAKE_VALUE = /example|fake|dummy|placeholder|not[-_]?real|x{6,}|(.)\1{7,}/i;
const RUNTIME_BUILT = /["'`]\s*\+|\+\s*["'`]|\$\{|\.repeat\(|\.join\(|fromCharCode\(/;

/** The fixture shape of a hit (`value` at `start` in `line`) in `file`, or null (a real secret). */
export const secretFixture = (file: string, line: string, value: string): SecretFixture | null => {
  if (!isTestPath(file)) return null;
  if (FAKE_VALUE.test(value)) return "fake";
  return RUNTIME_BUILT.test(line) ? "runtime" : null;
};

/** What the secret gate's hits are, by where they are (`SecretHit`'s file and fixture). */
export type SecretClass =
  | { readonly origin: "card"; readonly reason: "secret" | "secret-in-test" }
  | { readonly origin: "harness"; readonly reason: "gate-on-generated-output" };

/**
 * The gate's hits classified: every hit in generated output (`e2e/artifacts/**`, a run's own
 * output) is the harness's; every hit a test fixture (`secretFixture`) is `secret-in-test`; else a
 * real secret. Every class still blocks the card.
 */
export const classifySecretHits = (
  hits: ReadonlyArray<{ readonly file: string; readonly fixture?: SecretFixture | undefined }>,
): SecretClass => {
  if (hits.length > 0 && hits.every((h) => isGeneratedPath(h.file))) {
    return { origin: "harness", reason: "gate-on-generated-output" };
  }
  if (hits.length > 0 && hits.every((h) => h.fixture !== undefined)) return { origin: "card", reason: "secret-in-test" };
  return { origin: "card", reason: "secret" };
};

// ---------------------------------------------------------------- skipped tests

const ANSI_COLOUR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/**
 * The tests a merge check skipped because of its sandbox, from its output: the ones that said so
 * (`SANDBOX_SKIP_MARKER <name> — <reason>`, printed by a test that skips itself in the sandbox),
 * each once. The runner's own "N skipped" is not counted: it also holds ordinary `.skip`/`.todo`
 * and platform skips, which have nothing to do with the sandbox. Null: none.
 */
export const parseSandboxSkips = (output: string): SandboxSkips | null => {
  const named = new Map<string, TestSkip>();
  for (const raw of output.split("\n")) {
    const line = raw.replace(ANSI_COLOUR, "").trim();
    const at = line.indexOf(SANDBOX_SKIP_MARKER);
    if (at !== -1) {
      const rest = line.slice(at + SANDBOX_SKIP_MARKER.length).trim();
      const split = rest.search(/\s+[—–-]\s+/);
      const name = clip((split === -1 ? rest : rest.slice(0, split)).trim(), 200);
      const reason = clip(split === -1 ? "skipped in the sandbox" : rest.slice(split).replace(/^\s+[—–-]\s+/, "").trim(), 300);
      if (name !== "" && !named.has(name)) named.set(name, { name, reason });
    }
  }
  const tests = [...named.values()].slice(0, TEST_SKIPS_KEPT_MAX);
  return named.size === 0 ? null : { count: named.size, tests };
};

/** Two checks' skips as one (counts added, names once). */
export const mergeSandboxSkips = (a: SandboxSkips | null, b: SandboxSkips | null): SandboxSkips | null => {
  if (a === null) return b;
  if (b === null) return a;
  const names = new Set(a.tests.map((t) => t.name));
  return {
    count: a.count + b.count,
    tests: [...a.tests, ...b.tests.filter((t) => !names.has(t.name))].slice(0, TEST_SKIPS_KEPT_MAX),
  };
};

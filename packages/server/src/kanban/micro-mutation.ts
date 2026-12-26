import { Effect } from "effect";
import { isUniversalTestPath } from "./steward.js";

/*
 * Board Workflow v2.1 — Phase 5: Zero-LLM, Language-Agnostic Diff-Scoped Micro-Mutation Gate.
 *
 * Hardened against M7:
 *   1. Diff parser increments `currentLine` ONLY on `" "` context lines (never `\ No newline at end of file`),
 *      and resets `currentFile = null` on `+++ /dev/null` (deleted files).
 *   2. Language-scoped keyword rules: `\band\b`/`\bor\b`/`True`/`False` apply ONLY on Python/Ruby/Elixir
 *      files, never mutating English words in JS/TS/Go/Rust/Swift/Java strings!
 *   3. Masks string literals and trailing inline comments before matching mutation operators so
 *      strings/messages are never mutated into noisy surviving mutants.
 */

export const MUTATION_MAX_BASELINE_MS = 5_000;
export const MUTATION_DEFAULT_MAX_MUTANTS = 8;
export const MUTATION_DEFAULT_BUDGET_MS = 20_000;

export interface DiffMutant {
  readonly id: string;
  readonly file: string;
  readonly line: number;
  readonly original: string;
  readonly mutated: string;
  readonly description: string;
}

interface MutationRule {
  readonly pattern: RegExp;
  readonly replace: (match: string) => string;
  readonly describe: (match: string, replacement: string) => string;
  /** Optional file extension whitelist for language-specific keywords (M7). */
  readonly extensions?: ReadonlySet<string>;
}

const WORD_LOGIC_EXTS: ReadonlySet<string> = new Set([".py", ".rb", ".ex", ".exs"]);

const MUTATION_RULES: ReadonlyArray<MutationRule> = [
  { pattern: /===/, replace: () => "!==", describe: () => "flipped === to !==" },
  { pattern: /!==/, replace: () => "===", describe: () => "flipped !== to ===" },
  { pattern: /(?<![=!<>])==(?!=)/, replace: () => "!=", describe: () => "flipped == to !=" },
  { pattern: /!=(?!=)/, replace: () => "==", describe: () => "flipped != to ==" },
  { pattern: />=/, replace: () => ">", describe: () => "tightened >= to >" },
  { pattern: /<=/, replace: () => "<", describe: () => "tightened <= to <" },
  { pattern: /&&/, replace: () => "||", describe: () => "flipped && to ||" },
  { pattern: /\|\|/, replace: () => "&&", describe: () => "flipped || to &&" },
  { pattern: /\band\b/, replace: () => "or", describe: () => "flipped 'and' to 'or'", extensions: WORD_LOGIC_EXTS },
  { pattern: /\bor\b/, replace: () => "and", describe: () => "flipped 'or' to 'and'", extensions: WORD_LOGIC_EXTS },
  { pattern: /\btrue\b/, replace: () => "false", describe: () => "flipped true to false" },
  { pattern: /\bfalse\b/, replace: () => "true", describe: () => "flipped false to true" },
  { pattern: /\bTrue\b/, replace: () => "False", describe: () => "flipped True to False", extensions: WORD_LOGIC_EXTS },
  { pattern: /\bFalse\b/, replace: () => "True", describe: () => "flipped False to True", extensions: WORD_LOGIC_EXTS },
];

const COMMENT_OR_IMPORT_LINE = /^\s*(?:\/\/|\/\*|\*|#|--|import\b|from\b|export\s+type\b|type\b|interface\b|package\b|use\b)/;

const extensionOf = (file: string): string => {
  const dot = file.lastIndexOf(".");
  return dot === -1 ? "" : file.slice(dot).toLowerCase();
};

/**
 * Replaces single/double/backtick string literal contents and trailing `//` comments with spaces
 * of identical length so operator regexes match ONLY real code indices without shifting offsets (M7).
 */
const maskStringsAndTrailingComments = (code: string): string => {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (quote !== null) {
      if (ch === "\\" && i + 1 < code.length) {
        out += "  ";
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      out += " ";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += " ";
      continue;
    }
    if (ch === "/" && code[i + 1] === "/") {
      out += " ".repeat(code.length - i);
      break;
    }
    out += ch;
  }
  return out;
};

/**
 * Extracts deterministic surgical 1-line mutants from a unified diff (non-test source files only).
 */
export const generateDiffMutants = (
  unifiedDiff: string,
  maxMutants = MUTATION_DEFAULT_MAX_MUTANTS,
): ReadonlyArray<DiffMutant> => {
  const mutants: DiffMutant[] = [];
  let currentFile: string | null = null;
  let currentLine = 0;

  for (const rawLine of unifiedDiff.split("\n")) {
    if (mutants.length >= maxMutants) break;

    if (rawLine.startsWith("+++ ")) {
      // Reset on deleted files (`+++ /dev/null`) so lines never attach to a stale previous file (M7).
      currentFile = rawLine.startsWith("+++ b/") ? rawLine.slice(6).trim() : null;
      continue;
    }
    if (rawLine.startsWith("--- ")) continue;
    if (rawLine.startsWith("@@")) {
      const m = /\+(\d+)/.exec(rawLine);
      if (m !== null) currentLine = Number.parseInt(m[1]!, 10) - 1;
      continue;
    }
    if (currentFile === null || isUniversalTestPath(currentFile)) continue;

    if (rawLine.startsWith("+")) {
      currentLine += 1;
      const code = rawLine.slice(1);
      if (code.trim() === "" || COMMENT_OR_IMPORT_LINE.test(code)) continue;
      if (/\b(?:console\.|log(?:ger)?\.|println!|fmt\.Print|print\()/i.test(code)) continue;

      const ext = extensionOf(currentFile);
      const masked = maskStringsAndTrailingComments(code);

      for (const rule of MUTATION_RULES) {
        if (rule.extensions !== undefined && !rule.extensions.has(ext)) continue;
        const match = rule.pattern.exec(masked);
        if (match === null) continue;
        const rep = rule.replace(match[0]);
        const mutated = `${code.slice(0, match.index)}${rep}${code.slice(match.index + match[0].length)}`;
        if (mutated === code) continue;
        mutants.push({
          id: `m-${mutants.length + 1}`,
          file: currentFile,
          line: currentLine,
          original: code,
          mutated,
          description: rule.describe(match[0], rep),
        });
        break;
      }
    } else if (rawLine.startsWith(" ")) {
      // Increment ONLY on real context lines — never on `\ No newline at end of file` or headers (M7).
      currentLine += 1;
    }
  }

  return mutants;
};

export interface MicroMutationReport {
  readonly ran: boolean;
  readonly skipReason: string | null;
  readonly total: number;
  readonly killed: number;
  readonly survived: ReadonlyArray<DiffMutant>;
  readonly durationMs: number;
}

/**
 * Evaluates diff mutants against a caller-supplied test runner seam (which applies the 1-line
 * edit in an isolated scratch slot, runs the fast unit test, and restores the line).
 */
export const runMicroMutationAdvisory = (p: {
  readonly unifiedDiff: string;
  readonly baselineUnitDurationMs: number;
  readonly maxMutants?: number;
  readonly budgetMs?: number;
  /** Returns `true` when tests FAILED (mutant killed!), `false` when tests still PASSED (mutant survived!). */
  readonly testMutantKilled: (mutant: DiffMutant) => Effect.Effect<boolean>;
  readonly nowMs?: () => number;
}): Effect.Effect<MicroMutationReport> =>
  Effect.gen(function* () {
    const now = p.nowMs ?? (() => Date.now());
    if (p.baselineUnitDurationMs > MUTATION_MAX_BASELINE_MS) {
      return {
        ran: false,
        skipReason: `baseline unit suite (${p.baselineUnitDurationMs} ms) exceeds ${MUTATION_MAX_BASELINE_MS} ms fast-mutation threshold`,
        total: 0,
        killed: 0,
        survived: [],
        durationMs: 0,
      } satisfies MicroMutationReport;
    }

    const mutants = generateDiffMutants(p.unifiedDiff, p.maxMutants ?? MUTATION_DEFAULT_MAX_MUTANTS);
    if (mutants.length === 0) {
      return {
        ran: false,
        skipReason: "no mutable control-flow or boundary lines in diff",
        total: 0,
        killed: 0,
        survived: [],
        durationMs: 0,
      } satisfies MicroMutationReport;
    }

    const started = now();
    const budget = p.budgetMs ?? MUTATION_DEFAULT_BUDGET_MS;
    let tested = 0;
    let killed = 0;
    const survived: DiffMutant[] = [];

    for (const m of mutants) {
      if (now() - started >= budget) break;
      tested += 1;
      const isKilled = yield* p.testMutantKilled(m);
      if (isKilled) killed += 1;
      else survived.push(m);
    }

    return {
      ran: true,
      skipReason: null,
      total: tested,
      killed,
      survived,
      durationMs: Math.max(0, now() - started),
    } satisfies MicroMutationReport;
  });

/** Crisp single-line advisory formatted for `PreReviewPacket`. */
export const formatMutationAdvisory = (r: MicroMutationReport): string | null => {
  if (!r.ran || r.total === 0) return null;
  const pct = Math.round((r.killed / r.total) * 100);
  if (r.survived.length === 0) {
    return `${r.killed}/${r.total} diff mutants killed (100%) in ${r.durationMs} ms`;
  }
  const list = r.survived
    .slice(0, 4)
    .map((m) => `${m.file}:${m.line} (${m.description})`)
    .join(", ");
  return `${r.killed}/${r.total} diff mutants killed (${pct}%); surviving: ${list}`;
};

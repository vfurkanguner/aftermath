import type { WorktreeError } from "@aftermath/contracts";
import { Effect } from "effect";
import { changedFiles, gatesBase, scanAddedLines, unrecordedMainChanges, untrackedNestedRepos } from "../git/worktree.js";
import { isRuleFile } from "../sandbox/policy.js";
import { type SecretFixture, secretFixture } from "./harness-failures.js";

/*
 * C0 §3: the diff gates a card passes on every route to Review, Test (e2e) and Done. Rule files:
 * any path the card changed since its base (committed or not, untracked, deleted, renamed) for
 * which `isRuleFile` holds. Secrets: a built-in scanner over the lines the card added since its
 * base, and its untracked files. Git work only (no DB, no lock): callers run it outside the
 * project lock and any transaction, and pass the result in.
 *
 * The base is `gatesBase`: the card's branch point, or its merge base with a main commit the
 * harness recorded once the card has merged main (harness 2026-12-15), so files that reached the
 * branch from main (a workflow the owner committed there) never count as the card's change.
 */

/** One secret the scanner found: where, which kind, and the secret masked (never the secret). */
export interface SecretHit {
  readonly file: string;
  readonly line: number;
  readonly kind: string;
  readonly masked: string;
  /**
   * A hit in a test file that is plainly a fixture (`secretFixture`: a fake value, or one the line
   * builds at runtime). It still blocks the card; only the fix run's instruction differs.
   */
  readonly fixture?: SecretFixture;
}

/** A rule file as the card left it: its path and content hash (null: deleted). */
export interface RuleFileState {
  readonly path: string;
  readonly sha256: string | null;
}

export interface DiffGates {
  /** Rule files the card changed, sorted, each once. */
  readonly ruleFiles: ReadonlyArray<string>;
  /** The same rule files with their content hashes, in the same order. */
  readonly ruleFileStates: ReadonlyArray<RuleFileState>;
  /** Secrets in its added lines, in diff order; at most `SECRET_HITS_MAX`. */
  readonly secrets: ReadonlyArray<SecretHit>;
  /**
   * Of `ruleFiles`, those main also changed in commits the harness has not recorded yet
   * (`unrecordedMainChanges`): likely main's, still counted as the card's (fail closed). Only for
   * the refusal's words. Absent: none.
   */
  readonly unrecordedMain?: ReadonlyArray<string>;
}

/** The most hits one check keeps: enough to fix, small enough for a report. */
export const SECRET_HITS_MAX = 20;

/**
 * Spec §3's patterns. A prefix-only kind (`ghp_`, `sk-ant-`, `xoxb-`, …) needs a token body after
 * it, so the bare prefix in prose or in a pattern like these is not a hit.
 */
export const SECRET_PATTERNS: ReadonlyArray<{ readonly kind: string; readonly pattern: RegExp }> = [
  { kind: "private key", pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g },
  { kind: "AWS access key id", pattern: /AKIA[0-9A-Z]{16}/g },
  { kind: "GitHub token", pattern: /gh[pos]_[A-Za-z0-9]{36,}/g },
  { kind: "GitHub token", pattern: /github_pat_[A-Za-z0-9_]{22,}/g },
  { kind: "Anthropic API key", pattern: /sk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: "OpenAI API key", pattern: /sk-proj-[A-Za-z0-9_-]{20,}/g },
  { kind: "OpenAI API key", pattern: /sk-[A-Za-z0-9]{40,}/g },
  { kind: "Slack token", pattern: /xox[abpr]-[A-Za-z0-9-]{10,}/g },
  { kind: "Stripe live key", pattern: /[sr]k_live_[A-Za-z0-9]{10,}/g },
  { kind: "Google API key", pattern: /AIza[0-9A-Za-z_-]{35}/g },
];

/** A secret as it may be shown: its first 4 characters and `…`. */
export const maskSecret = (secret: string): string => `${secret.slice(0, 4)}…`;

/** The secrets in one line of text: kind and masked form, each match once. */
export const findSecrets = (text: string): ReadonlyArray<{ readonly kind: string; readonly masked: string }> =>
  findSecretValues(text).map(({ kind, masked }) => ({ kind, masked }));

/** `findSecrets` with each secret's value, for the scanner's own use only (never stored or shown). */
const findSecretValues = (
  text: string,
): ReadonlyArray<{ readonly kind: string; readonly masked: string; readonly value: string }> => {
  const out: Array<{ readonly kind: string; readonly masked: string; readonly value: string }> = [];
  const taken: Array<readonly [number, number]> = [];
  for (const { kind, pattern } of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    for (const m of text.matchAll(pattern)) {
      const start = m.index;
      const end = start + m[0].length;
      // One secret is one hit, even when two patterns match it (`sk-proj-…` and `sk-…`).
      if (taken.some(([s, e]) => start < e && s < end)) continue;
      taken.push([start, end]);
      out.push({ kind, masked: maskSecret(m[0]), value: m[0] });
    }
  }
  return out;
};

/**
 * Masking only: a private key from its BEGIN line through its END line, or to the end of the text
 * when the END line is missing (a cut-off tool result). The detection pattern above matches the
 * BEGIN line alone, which is enough to flag a diff but would leave the key body in clear here.
 */
export const PRIVATE_KEY_BLOCK = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$(?![\s\S]))/g;

/**
 * Combined single-pass alternation for `maskSecrets`: `PRIVATE_KEY_BLOCK` first so a full key block
 * wins over the bare BEGIN header, and `sk-ant-`/`sk-proj-` before `sk-` matching `SECRET_PATTERNS`.
 */
const MASK_SECRETS_ALL = new RegExp(
  [PRIVATE_KEY_BLOCK.source, ...SECRET_PATTERNS.map((p) => p.pattern.source)].join("|"),
  "g",
);

/**
 * Agent import: `text` with every secret the patterns find replaced by its masked form (`sk-a…`),
 * and how many were replaced. Overlapping matches count once, as in `findSecrets`; a private key
 * is masked whole (`PRIVATE_KEY_BLOCK`), never just its header.
 */
export const maskSecrets = (text: string): { readonly text: string; readonly count: number } => {
  let count = 0;
  MASK_SECRETS_ALL.lastIndex = 0;
  const replaced = text.replace(MASK_SECRETS_ALL, (match) => {
    count += 1;
    return maskSecret(match);
  });
  return count === 0 ? { text, count: 0 } : { text: replaced, count };
};

/**
 * C0 §3: the rule files and secrets in the card's change since its base (`gatesBase` of `baseSha`
 * and `trustedMain`, the newest main commit the harness recorded in `git_ref_moves`).
 */
export const checkDiffGates = (
  worktreePath: string,
  baseSha: string,
  trustedMain: string | null = null,
  mainRef: string | null = null,
): Effect.Effect<DiffGates, WorktreeError> =>
  Effect.gen(function* () {
    const base = yield* gatesBase(worktreePath, baseSha, trustedMain);
    // Only rule files need SHA-256 content hashes here; avoid opening & hashing every changed file.
    const files = yield* changedFiles(worktreePath, baseSha, { base, hashFilter: isRuleFile });
    const ruleFileStates = files
      .filter((f) => isRuleFile(f.path))
      .map((f) => ({ path: f.path, sha256: f.sha256 }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .filter((f, i, all) => i === 0 || all[i - 1]!.path !== f.path);
    const ruleFiles = ruleFileStates.map((f) => f.path);
    const secrets: SecretHit[] = [];
    yield* scanAddedLines(worktreePath, baseSha, ({ file, line, text }) => {
      if (secrets.length >= SECRET_HITS_MAX) return;
      for (const hit of findSecretValues(text)) {
        if (secrets.length >= SECRET_HITS_MAX) return;
        const fixture = secretFixture(file, text, hit.value);
        secrets.push({ file, line, kind: hit.kind, masked: hit.masked, ...(fixture === null ? {} : { fixture }) });
      }
    }, { base });
    if (ruleFiles.length === 0) return { ruleFiles, ruleFileStates, secrets };
    const onMain = new Set(yield* unrecordedMainChanges(worktreePath, trustedMain, mainRef));
    const unrecordedMain = ruleFiles.filter((p) => onMain.has(p));
    return unrecordedMain.length > 0 ? { ruleFiles, ruleFileStates, secrets, unrecordedMain } : { ruleFiles, ruleFileStates, secrets };
  });

/** The gates could not be read (git failed): fail closed, nothing moves on. */
export const DIFF_GATES_UNREAD_COPY = "The card's changes could not be checked for rule files and secrets.";

/** The gates' refusal when the worktree holds an untracked nested git repository. */
export const nestedRepoCopy = (paths: ReadonlyArray<string>): string =>
  `The card's changes could not be checked for rule files and secrets: ${paths.join(", ")} is a nested git repository. Remove it, or list it in .gitignore.`;

/** `checkDiffGates`, or why it could not be read (a nested repository named, else the generic copy). */
export type GatesRead = DiffGates | { readonly unread: string };

/** `checkDiffGates` that never fails: an unreadable change becomes its refusal text (fail closed). */
export const readDiffGates = (
  worktreePath: string,
  baseSha: string,
  trustedMain: string | null = null,
  mainRef: string | null = null,
): Effect.Effect<GatesRead> =>
  untrackedNestedRepos(worktreePath).pipe(
    Effect.flatMap(
      (nested): Effect.Effect<GatesRead, WorktreeError> =>
        nested.length > 0 ? Effect.succeed({ unread: nestedRepoCopy(nested) }) : checkDiffGates(worktreePath, baseSha, trustedMain, mainRef),
    ),
    Effect.catch(() => Effect.succeed({ unread: DIFF_GATES_UNREAD_COPY })),
  );

/**
 * C0 §3: the gates without the rule files the owner let through (`Cards.ruleFilesAccepted`): a
 * rule file whose path and content hash the owner accepted no longer stops the card. Any other
 * content (an edit since, a new rule file) still does.
 */
export const withoutAcceptedRuleFiles = (gates: DiffGates, accepted: ReadonlyArray<RuleFileState>): DiffGates => {
  const ok = new Set(accepted.map((f) => `${f.path}\0${f.sha256 ?? "-"}`));
  const ruleFileStates = gates.ruleFileStates.filter((f) => !ok.has(`${f.path}\0${f.sha256 ?? "-"}`));
  const ruleFiles = ruleFileStates.map((f) => f.path);
  const unrecordedMain = gates.unrecordedMain?.filter((p) => ruleFiles.includes(p)) ?? [];
  const { unrecordedMain: _, ...rest } = gates;
  return unrecordedMain.length > 0 ? { ...rest, ruleFileStates, ruleFiles, unrecordedMain } : { ...rest, ruleFileStates, ruleFiles };
};

import type { WorktreeError } from "@aftermath/contracts";
import { Effect } from "effect";
import { changedFiles, scanAddedLines } from "../git/worktree.js";
import { isRuleFile } from "../sandbox/policy.js";

/*
 * C0 §3: the diff gates a card passes on every route to Review, Test (e2e) and Done. Rule files:
 * any path the card changed since its base (committed or not, untracked, deleted, renamed) for
 * which `isRuleFile` holds. Secrets: a built-in scanner over the lines the card added since its
 * base, and its untracked files. Git work only (no DB, no lock): callers run it outside the
 * project lock and any transaction, and pass the result in.
 */

/** One secret the scanner found: where, which kind, and the secret masked (never the secret). */
export interface SecretHit {
  readonly file: string;
  readonly line: number;
  readonly kind: string;
  readonly masked: string;
}

export interface DiffGates {
  /** Rule files the card changed, sorted, each once. */
  readonly ruleFiles: ReadonlyArray<string>;
  /** Secrets in its added lines, in diff order; at most `SECRET_HITS_MAX`. */
  readonly secrets: ReadonlyArray<SecretHit>;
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
export const findSecrets = (text: string): ReadonlyArray<{ readonly kind: string; readonly masked: string }> => {
  const out: Array<{ readonly kind: string; readonly masked: string }> = [];
  const taken: Array<readonly [number, number]> = [];
  for (const { kind, pattern } of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    for (const m of text.matchAll(pattern)) {
      const start = m.index;
      const end = start + m[0].length;
      // One secret is one hit, even when two patterns match it (`sk-proj-…` and `sk-…`).
      if (taken.some(([s, e]) => start < e && s < end)) continue;
      taken.push([start, end]);
      out.push({ kind, masked: maskSecret(m[0]) });
    }
  }
  return out;
};

/** C0 §3: the rule files and secrets in the card's change since `baseSha`. */
export const checkDiffGates = (worktreePath: string, baseSha: string): Effect.Effect<DiffGates, WorktreeError> =>
  Effect.gen(function* () {
    const files = yield* changedFiles(worktreePath, baseSha);
    const ruleFiles = [...new Set(files.map((f) => f.path).filter(isRuleFile))].sort();
    const secrets: SecretHit[] = [];
    yield* scanAddedLines(worktreePath, baseSha, ({ file, line, text }) => {
      if (secrets.length >= SECRET_HITS_MAX) return;
      for (const hit of findSecrets(text)) {
        if (secrets.length >= SECRET_HITS_MAX) return;
        secrets.push({ file, line, kind: hit.kind, masked: hit.masked });
      }
    });
    return { ruleFiles, secrets };
  });

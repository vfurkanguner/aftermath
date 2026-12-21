import { type CardRisk, RISK_LEVELS, RISK_POLICY_FILE, RISK_REASONS_MAX, type RiskLevel, stricterRisk } from "@aftermath/contracts";
import { isRuleFile } from "../sandbox/policy.js";
import { isTestPath } from "./test-paths.js";

/*
 * Risk policy (2026-12-12): the level a card's change gets, so review and test effort go where the
 * risk is. Pure: the engine reads the policy files and the change (git) and passes them in.
 *
 * A project holds `.aftermath-risk.json` files (`RISK_POLICY_FILE`) at its root and in any folder;
 * each covers its own folder's tree:
 *
 *   {
 *     "default": "normal",                      // a path no rule matches (optional)
 *     "strictNeedsOwner": true,                 // a strict path waits for the owner's Merge (optional)
 *     "rules": [
 *       { "paths": ["src/auth/**"], "level": "strict", "why": "sign-in" },
 *       { "paths": ["**\/*.css"], "level": "light", "why": "style", "maxLines": 40 }
 *     ]
 *   }
 *
 * A path's level: the deepest policy file that says something about it (a matching rule, else its
 * `default`) decides; within one file the last matching rule wins (as in `.gitignore`). With no
 * file saying anything, the built-in default: docs only and tests only are light, the rest normal.
 * A rule with `maxLines` matches only while the card's whole change is at most that many lines
 * (added + removed; unknown: no match), so "small copy/style changes" stay small.
 *
 * Always strict, whatever a policy says (a floor no rule lowers): rule files (C0 §1, the policy
 * file itself included) and paths with an auth, credential, secret, billing, payment, security,
 * keychain, password, privacy or user-data segment (source paths only: images and run artifacts,
 * `isArtifactPath`, never raise the level). The card's level is the strictest of its
 * paths', and the owner's raise on top (never lower).
 *
 * The policy files are read at the card's BASE (main as the card started), never from its own
 * change: a card cannot lower its own level by editing the policy (which, a rule file, stops it
 * for the owner anyway).
 */

export interface RiskRule {
  readonly paths: ReadonlyArray<string>;
  readonly level: RiskLevel;
  readonly why: string | null;
  readonly maxLines: number | null;
}

/** One policy file, parsed: `dir` is its folder relative to the root (`""`: the root). */
export interface RiskPolicy {
  readonly dir: string;
  readonly defaultLevel: RiskLevel | null;
  readonly strictNeedsOwner: boolean | null;
  readonly rules: ReadonlyArray<RiskRule>;
}

/** A policy file that could not be read as one: its path and why (shown on the card). */
export interface RiskPolicyError {
  readonly path: string;
  readonly error: string;
}

/** Policy files bigger than this are not read (an error, so the card is strict). */
export const RISK_POLICY_MAX_BYTES = 64 * 1024;
/** Rules one file may hold. */
export const RISK_RULES_MAX = 200;

const isLevel = (v: unknown): v is RiskLevel => typeof v === "string" && (RISK_LEVELS as readonly string[]).includes(v);

/** The folder of a policy file's path (`a/b/.aftermath-risk.json` → `a/b`; the root's → `""`). */
export const policyDirOf = (path: string): string => {
  const parts = path.split("/").filter((p) => p !== "" && p !== ".");
  return parts.slice(0, -1).join("/");
};

/** Whether a repo path is a risk policy file (its basename, case-folded as the rule-file check). */
export const isRiskPolicyFile = (path: string): boolean =>
  (path.split(/[\\/]+/).at(-1) ?? "").toLowerCase() === RISK_POLICY_FILE.toLowerCase();

/** A policy file's text, parsed, or why it is not a policy. */
export const parseRiskPolicy = (path: string, text: string): RiskPolicy | RiskPolicyError => {
  const bad = (error: string): RiskPolicyError => ({ path, error });
  if (text.length > RISK_POLICY_MAX_BYTES) return bad("too large");
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return bad("not valid JSON");
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return bad("not a JSON object");
  const o = doc as Record<string, unknown>;
  const def = o["default"];
  if (def !== undefined && !isLevel(def)) return bad(`"default" is not one of ${RISK_LEVELS.join(", ")}`);
  const owner = o["strictNeedsOwner"];
  if (owner !== undefined && typeof owner !== "boolean") return bad(`"strictNeedsOwner" is not true or false`);
  const rawRules = o["rules"] ?? [];
  if (!Array.isArray(rawRules)) return bad(`"rules" is not a list`);
  if (rawRules.length > RISK_RULES_MAX) return bad(`more than ${RISK_RULES_MAX} rules`);
  const rules: RiskRule[] = [];
  for (const [i, raw] of rawRules.entries()) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return bad(`rule ${i + 1} is not an object`);
    const r = raw as Record<string, unknown>;
    const paths = typeof r["paths"] === "string" ? [r["paths"]] : r["paths"];
    if (!Array.isArray(paths) || paths.length === 0 || !paths.every((p) => typeof p === "string" && p.trim() !== "")) {
      return bad(`rule ${i + 1}: "paths" is not a list of patterns`);
    }
    if (!isLevel(r["level"])) return bad(`rule ${i + 1}: "level" is not one of ${RISK_LEVELS.join(", ")}`);
    const why = r["why"];
    if (why !== undefined && typeof why !== "string") return bad(`rule ${i + 1}: "why" is not text`);
    const maxLines = r["maxLines"];
    if (maxLines !== undefined && !(typeof maxLines === "number" && Number.isInteger(maxLines) && maxLines >= 0)) {
      return bad(`rule ${i + 1}: "maxLines" is not a whole number`);
    }
    rules.push({
      paths: (paths as string[]).map((p) => p.trim()),
      level: r["level"],
      why: why === undefined || why.trim() === "" ? null : why.trim().slice(0, 120),
      maxLines: maxLines === undefined ? null : (maxLines as number),
    });
  }
  return {
    dir: policyDirOf(path),
    defaultLevel: def === undefined ? null : def,
    strictNeedsOwner: owner === undefined ? null : owner,
    rules,
  };
};

const escapeRe = (s: string): string => s.replace(/[.+^${}()|[\]\\]/g, "\\$&");

/** One glob (`*`, `?`, `**`, `{a,b}`) as a regex body over a `/`-separated path. */
const globBody = (glob: string): string => {
  let out = "";
  let i = 0;
  while (i < glob.length) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // `**/` any folders (none included); a trailing `**` anything below.
        if (glob[i + 2] === "/") {
          out += "(?:[^/]+/)*";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
    } else if (c === "?") {
      out += "[^/]";
      i += 1;
    } else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end === -1) {
        out += "\\{";
        i += 1;
      } else {
        out += `(?:${glob
          .slice(i + 1, end)
          .split(",")
          .map(globBody)
          .join("|")})`;
        i = end + 1;
      }
    } else {
      out += escapeRe(c);
      i += 1;
    }
  }
  return out;
};

/**
 * Whether `path` (relative to the policy's folder) matches `pattern`. A pattern with no `/` (other
 * than a trailing one) matches a file's name, or a folder's, at any depth (`*.md`, `docs`); one
 * with a `/` is anchored at the policy's folder (`src/auth/**`; a leading `/` is dropped). A
 * pattern ending in `/` (or naming a folder) matches everything under it. Case-sensitive, as git.
 */
const PATTERN_CACHE_MAX = 1_024;
const patternCache = new Map<string, RegExp | null>();

const compilePattern = (pattern: string): RegExp | null => {
  const cached = patternCache.get(pattern);
  if (cached !== undefined) return cached;
  let p = pattern.trim();
  if (p === "") {
    patternCache.set(pattern, null);
    return null;
  }
  const dirOnly = p.endsWith("/");
  if (dirOnly) p = p.replace(/\/+$/, "");
  const anchored = p.includes("/");
  if (p.startsWith("/")) p = p.replace(/^\/+/, "");
  const body = globBody(p);
  // The pattern names the path itself, or a folder the path lies in.
  const re = anchored
    ? new RegExp(`^${body}${dirOnly ? "/.*" : "(?:/.*)?"}$`)
    : new RegExp(`(?:^|/)${body}${dirOnly ? "/.*" : "(?:/.*)?"}$`);
  if (patternCache.size >= PATTERN_CACHE_MAX) patternCache.clear();
  patternCache.set(pattern, re);
  return re;
};

export const matchesPattern = (pattern: string, path: string): boolean => {
  const re = compilePattern(pattern);
  return re !== null && re.test(path);
};

/** Docs: Markdown and text files, and anything under a `docs` folder. Rule files excepted (strict). */
const DOC_FILE = /\.(?:md|mdx|markdown|txt|rst|adoc)$/i;
export const isDocPath = (path: string): boolean => {
  const parts = path.split("/");
  return DOC_FILE.test(parts.at(-1) ?? "") || parts.slice(0, -1).some((d) => d.toLowerCase() === "docs");
};

/**
 * The always-strict floor's sensitive segments: a folder or a file name that is, or starts with,
 * one of these words (`auth/`, `auth-worker/`, `oauth.ts`, `credentials.ts`, `billing/`,
 * `security.md`, `user-data/`); `author.ts` and `tokenizer.ts` are not.
 */
const SENSITIVE_SEGMENT =
  /^(?:auth|oauth|authn|authz|credentials?|secrets?|billing|payments?|security|keychain|passwords?|privacy|user[-_]?data|pii)(?:$|[._-])/i;

/**
 * AFT-595: images and run artifacts are not source. A screenshot named `billing-….png` or a report
 * under `e2e/artifacts/` made a card strict through the sensitive floor; such a path never raises
 * the level (built-in: light). Images, videos and traces by extension anywhere; and run output
 * (HTML, JSON, XML, text, logs, archives) under an artifact folder (`artifacts`, `screenshots`,
 * `test-results`, `playwright-report`, `reports`, …). A folder's name alone never makes a file an
 * artifact: code there (`src/auth/screenshots/capture.ts`) is source and keeps the floor.
 */
const ARTIFACT_FILE = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg|tiff?|heic|mp4|webm|mov|trace|har)$/i;
/** AFT-613: source roots: a report folder under one is source (a template, a config), not run output. */
const SOURCE_DIRS = new Set(["src", "lib", "source", "app"]);
const ARTIFACT_DIRS = new Set([
  "artifacts",
  "e2e-artifacts",
  "screenshots",
  "test-results",
  "playwright-report",
  "blob-report",
  "test-report",
  "test-reports",
  "e2e-report",
  "e2e-reports",
  ".aftermath",
  "report",
  "reports",
]);
/** Run output a test or report writes: never code (review of AFT-595: the folder rule matched source too). */
const RUN_OUTPUT_FILE = /\.(?:html?|json|xml|log|txt|zip|gz|csv)$/i;
export const isArtifactPath = (path: string): boolean => {
  const parts = path.split("/");
  const name = parts.at(-1) ?? "";
  const dirs = parts.slice(0, -1);
  if (ARTIFACT_FILE.test(name)) return true;
  if (!RUN_OUTPUT_FILE.test(name)) return false;
  // AFT-613: run output sits in an artifact folder that no source root or sensitive module holds
  // (`e2e/artifacts/…`, `test-results/…`): `src/billing/reports/invoice.html` is source.
  for (const d of dirs) {
    if (ARTIFACT_DIRS.has(d.toLowerCase())) return true;
    if (SOURCE_DIRS.has(d.toLowerCase()) || SENSITIVE_SEGMENT.test(d)) return false;
  }
  return false;
};

/** Why `path` is strict whatever the policy says, or null. */
export const strictFloorOf = (path: string): string | null => {
  if (isRiskPolicyFile(path)) return "the risk policy itself";
  if (isRuleFile(path)) return "a rule file";
  // AFT-595: the sensitive segments are read from source paths only, never an artifact's name.
  if (isArtifactPath(path)) return null;
  const hit = path.split("/").find((s) => SENSITIVE_SEGMENT.test(s));
  return hit === undefined ? null : `auth, credentials, billing, user data or security (${hit})`;
};

/** One path's level and why, and whether the policy holds it (strict) for the owner. */
export interface PathRisk {
  readonly path: string;
  readonly level: RiskLevel;
  readonly why: string;
  readonly ownerApproval: boolean;
}

/** The policy files that cover `path`, shallowest first. */
const coveringPolicies = (policies: ReadonlyArray<RiskPolicy>, path: string): RiskPolicy[] =>
  policies
    .filter((p) => p.dir === "" || path.startsWith(`${p.dir}/`))
    .sort((a, b) => (a.dir === "" ? 0 : a.dir.split("/").length) - (b.dir === "" ? 0 : b.dir.split("/").length));

const relativeTo = (dir: string, path: string): string => (dir === "" ? path : path.slice(dir.length + 1));

const policyName = (dir: string): string => (dir === "" ? RISK_POLICY_FILE : `${dir}/${RISK_POLICY_FILE}`);

/** `path`'s level under `policies` (see the module's comment). `changedLines`: the card's whole change, null unknown. */
export const pathRisk = (policies: ReadonlyArray<RiskPolicy>, path: string, changedLines: number | null): PathRisk => {
  const covering = coveringPolicies(policies, path);
  // The nearest file that says whether strict waits for the owner.
  const ownerSays = [...covering].reverse().find((p) => p.strictNeedsOwner !== null)?.strictNeedsOwner ?? false;
  const floor = strictFloorOf(path);
  if (floor !== null) return { path, level: "strict", why: floor, ownerApproval: ownerSays };
  let decided: { level: RiskLevel; why: string } | null = null;
  for (const policy of covering) {
    const rel = relativeTo(policy.dir, path);
    let hit: RiskRule | null = null;
    for (const rule of policy.rules) {
      if (rule.maxLines !== null && (changedLines === null || changedLines > rule.maxLines)) continue;
      if (rule.paths.some((pattern) => matchesPattern(pattern, rel))) hit = rule;
    }
    if (hit !== null) {
      decided = { level: hit.level, why: hit.why ?? `${policyName(policy.dir)}: ${hit.paths.join(", ")}` };
    } else if (policy.defaultLevel !== null) {
      decided = { level: policy.defaultLevel, why: `${policyName(policy.dir)}: default` };
    }
  }
  if (decided === null) {
    decided = isTestPath(path)
      ? { level: "light", why: "tests only" }
      : isDocPath(path)
        ? { level: "light", why: "docs only" }
        : isArtifactPath(path)
          ? { level: "light", why: "images and run artifacts" }
          : { level: "normal", why: "default" };
  }
  return { path, ...decided, ownerApproval: decided.level === "strict" && ownerSays };
};

/** The policy's level for a whole change (before the owner's raise). */
export interface ChangeRisk {
  readonly level: RiskLevel;
  readonly reasons: ReadonlyArray<string>;
  readonly ownerApproval: boolean;
}

/**
 * A change's level: the strictest of its paths', with why (the deciding paths' reasons, grouped,
 * at most `RISK_REASONS_MAX`). A policy file that could not be read makes it strict (fail closed:
 * the owner's policy is not what it says). No change read (`paths` null) or none at all: normal.
 */
export const changeRisk = (p: {
  readonly policies: ReadonlyArray<RiskPolicy>;
  readonly errors: ReadonlyArray<RiskPolicyError>;
  readonly paths: ReadonlyArray<string> | null;
  readonly changedLines: number | null;
}): ChangeRisk => {
  if (p.errors.length > 0) {
    return {
      level: "strict",
      reasons: p.errors.slice(0, RISK_REASONS_MAX).map((e) => `${e.path} could not be read: ${e.error}`),
      ownerApproval: false,
    };
  }
  if (p.paths === null) return { level: "normal", reasons: ["the change could not be read"], ownerApproval: false };
  if (p.paths.length === 0) return { level: "normal", reasons: ["no change"], ownerApproval: false };
  const sortedPolicies = [...p.policies].sort(
    (a, b) => (a.dir === "" ? 0 : a.dir.split("/").length) - (b.dir === "" ? 0 : b.dir.split("/").length),
  );
  const each = p.paths.map((path) => pathRisk(sortedPolicies, path, p.changedLines));
  const level = each.reduce<RiskLevel>((acc, r) => stricterRisk(acc, r.level), "light");
  const deciding = each.filter((r) => r.level === level);
  // Grouped by reason, in first-seen order: "docs only (3 files)", "sign-in: src/auth/x.ts".
  const groups = new Map<string, string[]>();
  for (const r of deciding) {
    let list = groups.get(r.why);
    if (list === undefined) {
      list = [];
      groups.set(r.why, list);
    }
    list.push(r.path);
  }
  const reasons = [...groups.entries()]
    .slice(0, RISK_REASONS_MAX)
    .map(([why, paths]) => (paths.length === 1 ? `${why}: ${paths[0]}` : `${why} (${paths.length} files)`));
  return { level, reasons, ownerApproval: level === "strict" && deciding.some((r) => r.ownerApproval) };
};

/** The card's risk as the board shows it: the policy's level with the owner's raise on top. */
export const cardRiskOf = (computed: ChangeRisk | null, raised: RiskLevel | null): CardRisk | null => {
  if (computed === null && raised === null) return null;
  const base = computed?.level ?? "normal";
  const level = raised === null ? base : stricterRisk(base, raised);
  return {
    level,
    computed: computed?.level ?? null,
    reasons: computed?.reasons ?? [],
    raised,
    ownerApproval: (computed?.ownerApproval ?? false) && level === "strict",
  };
};

/** The level the pipeline follows for a card: `normal` until its change was read and nothing raised. */
export const effectiveRisk = (risk: CardRisk | null): RiskLevel => risk?.level ?? "normal";

/** The card's activity line once its level is read ("Risk: light — docs only: README.md"). */
export const riskLine = (risk: CardRisk): string =>
  `Risk: ${risk.level}${risk.reasons.length > 0 ? ` — ${risk.reasons.join("; ")}` : ""}${
    risk.raised !== null && risk.computed !== risk.level ? " (raised by the owner)" : ""
  }`.slice(0, 500);

/** A raise's activity line. */
export const riskRaisedLine = (raised: RiskLevel | null): string =>
  raised === null ? "Risk level: back to the policy's" : `Risk level raised to ${raised} by the owner`;

/**
 * A change's level from what git read (`riskInputs`) and its changed paths. Either unread (null):
 * strict, fail closed (a policy that cannot be read may hold strict paths).
 */
export const changeRiskFrom = (
  inputs: { readonly policies: ReadonlyArray<{ readonly path: string; readonly text: string | null }>; readonly changedLines: number | null } | null,
  paths: ReadonlyArray<string> | null,
): ChangeRisk => {
  if (inputs === null || paths === null) {
    return { level: "strict", reasons: ["the change or the risk policy could not be read"], ownerApproval: false };
  }
  const policies: RiskPolicy[] = [];
  const errors: RiskPolicyError[] = [];
  for (const file of inputs.policies) {
    const parsed = file.text === null ? { path: file.path, error: "unreadable" } : parseRiskPolicy(file.path, file.text);
    if ("error" in parsed) errors.push(parsed);
    else policies.push(parsed);
  }
  return changeRisk({ policies, errors, paths, changedLines: inputs.changedLines });
};

/** A stored `cards.risk` (JSON `ChangeRisk`), or null when absent or not one. */
export const parseStoredRisk = (json: string | null): ChangeRisk | null => {
  if (json === null) return null;
  try {
    const v = JSON.parse(json) as Record<string, unknown>;
    if (typeof v !== "object" || v === null || !isLevel(v["level"])) return null;
    const reasons = Array.isArray(v["reasons"]) ? v["reasons"].filter((r): r is string => typeof r === "string") : [];
    return { level: v["level"], reasons: reasons.slice(0, RISK_REASONS_MAX), ownerApproval: v["ownerApproval"] === true };
  } catch {
    return null;
  }
};

/** The card's risk from its row (`cards.risk`, `cards.risk_raised`). */
export const cardRiskOfRow = (row: { readonly risk: string | null; readonly riskRaised: RiskLevel | null }): CardRisk | null =>
  cardRiskOf(parseStoredRisk(row.risk), row.riskRaised);

/** A light card's approve that skips Test (e2e). */
export const LIGHT_DONE_LINE = "Review approved → Merge (light change: no Test (e2e) step; the merge check still runs)";
/** A light card's approve that could not skip Test: its work could not be committed and re-approved. */
export const LIGHT_DONE_FALLBACK_LINE = "Light change, but its work could not be committed after the review → Test (e2e)";
/** A strict card the policy holds for the owner's Merge. */
export const STRICT_OWNER_HOLD_LINE = "Strict change: tests passed → waits in Merge for the owner's Merge";
/** AFT-615: a strict card the policy holds that skipped Test (unit tests stand in). */
export const STRICT_OWNER_HOLD_NO_E2E_LINE = "Strict change: no Test (e2e) step → waits in Merge for the owner's Merge";

/** The review prompt's risk section: what this level asks of the reviewer. */
export const reviewRiskSection = (risk: CardRisk | null): string | null => {
  if (risk === null || risk.level === "normal") return null;
  const why = risk.reasons.length > 0 ? ` (${risk.reasons.join("; ")})` : "";
  return risk.level === "light"
    ? `Risk level: light${why}. This change takes the light path: no Test (e2e) step follows your approve and no follow-up card is opened. Check that it is correct and stays as small and harmless as its level says (a change that does more than that is a major finding). Report blocker and major findings only; leave minor and nit ones out.`
    : `Risk level: strict${why}. Review it thoroughly: security, credentials and user data, sandbox and trust rules, data migrations, and how it can fail; a change here that is not clearly safe is a major finding.${
        risk.ownerApproval ? " The owner approves it before it merges." : ""
      }`;
};

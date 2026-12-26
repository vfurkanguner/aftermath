import type { RiskLevel, WorkflowMergeConfig } from "@aftermath/contracts";
import {
  diffWeakensTests,
  isForbiddenAutoEditPath,
  isUniversalTestPath,
  normalizeRepoPath,
  normalizeStrictPathSet,
} from "./steward.js";

/*
 * Board Workflow v2.1 — Phase 4: Bounded In-Queue Mechanical Conflict Fixer.
 *
 * Security invariants (hardened against B5):
 *   1. NEVER runs on `strict`-risk cards, C0 rule files (`isRuleFile`), security/auth/billing floor
 *      paths (`strictFloorOf`), or normalized/case-folded `strictPaths`.
 *   2. NEVER edits or deletes test files (`isUniversalTestPath`, C0-4).
 *   3. May edit ONLY the conflicted file set, within `config.conflictFixerMaxLines`.
 *   4. Requires `resolvedContents` to cover EVERY modified file and checks for all git conflict
 *      markers including diff3/zdiff3 ancestor markers (`<<<<<<<`, `|||||||`, `=======`, `>>>>>>>`).
 */

const CONFLICT_MARKER_LINE = /^(?:<{7}|\|{7}|={7}|>{7})(?:\s|$)/m;

export interface ConflictEligibility {
  readonly eligible: boolean;
  readonly reason: string;
}

export const canAutoResolveConflict = (p: {
  readonly risk: RiskLevel;
  readonly config: WorkflowMergeConfig;
  readonly conflictedFiles: ReadonlyArray<string>;
  readonly strictPaths?: ReadonlySet<string>;
}): ConflictEligibility => {
  if (p.config.conflictFixerMaxLines <= 0) {
    return { eligible: false, reason: "in-queue conflict fixer is disabled" };
  }
  if (p.risk === "strict") {
    return { eligible: false, reason: "strict-risk card conflicts require full review" };
  }
  if (p.conflictedFiles.length === 0) {
    return { eligible: false, reason: "no conflicted files reported" };
  }
  const strictSet = normalizeStrictPathSet(p.strictPaths);
  for (const rawFile of p.conflictedFiles) {
    const file = normalizeRepoPath(rawFile);
    const forbidden = isForbiddenAutoEditPath(file, strictSet);
    if (forbidden !== null) {
      return { eligible: false, reason: `conflict touches ${forbidden}` };
    }
    if (isUniversalTestPath(file)) {
      return { eligible: false, reason: `conflict touches test file (C0-4): ${file}` };
    }
  }
  return { eligible: true, reason: "eligible for bounded mechanical conflict resolution" };
};

export interface ConflictResolutionStats {
  readonly conflictedFiles: ReadonlyArray<string>;
  readonly modifiedFiles: ReadonlyArray<string>;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly resolvedContents: ReadonlyMap<string, string>;
  readonly unifiedDiff: string;
  readonly diffGatesPassed: boolean;
  readonly checksPassed: boolean;
}

export type ConflictVerification =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly ejectToReview: true; readonly reason: string };

/** Verifies an in-queue conflict resolution deterministically before allowing merge (B5). */
export const verifyConflictResolution = (p: {
  readonly stats: ConflictResolutionStats;
  readonly maxLines: number;
  readonly strictPaths?: ReadonlySet<string>;
}): ConflictVerification => {
  const reject = (reason: string): ConflictVerification => ({ accepted: false, ejectToReview: true, reason });
  const allowed = new Set(p.stats.conflictedFiles.map((f) => normalizeRepoPath(f).toLowerCase()));
  const strictSet = normalizeStrictPathSet(p.strictPaths);
  const normalizedContents = new Map<string, string>();
  for (const [k, v] of p.stats.resolvedContents) {
    normalizedContents.set(normalizeRepoPath(k).toLowerCase(), v);
  }

  if (p.stats.modifiedFiles.length === 0) {
    return reject("conflict fixer modified no files");
  }
  for (const rawFile of p.stats.conflictedFiles) {
    const file = normalizeRepoPath(rawFile);
    const content = normalizedContents.get(file.toLowerCase());
    if (content === undefined) {
      return reject(`missing resolved file content verification for conflicted file ${file}`);
    }
    if (CONFLICT_MARKER_LINE.test(content)) {
      return reject(`unresolved git conflict markers remain in ${file}`);
    }
  }
  for (const rawFile of p.stats.modifiedFiles) {
    const file = normalizeRepoPath(rawFile);
    if (!allowed.has(file.toLowerCase())) {
      return reject(`conflict fixer edited unconflicted file: ${file}`);
    }
    const forbidden = isForbiddenAutoEditPath(file, strictSet);
    if (forbidden !== null) {
      return reject(`conflict fixer touched ${forbidden}`);
    }
    if (isUniversalTestPath(file)) {
      return reject(`conflict fixer touched test file (C0-4): ${file}`);
    }
  }
  const totalLines = p.stats.addedLines + p.stats.removedLines;
  if (totalLines > p.maxLines) {
    return reject(`conflict resolution (${totalLines} lines) exceeds limit (${p.maxLines})`);
  }
  if (diffWeakensTests(p.stats.modifiedFiles, p.stats.unifiedDiff)) {
    return reject("conflict resolution weakens or skips tests (C0-4)");
  }
  if (!p.stats.diffGatesPassed) {
    return reject("conflict resolution failed diff gates");
  }
  if (!p.stats.checksPassed) {
    return reject("conflict resolution failed post-merge checks");
  }
  return { accepted: true };
};

// ------------------------------------------------------------------------------------- Deterministic mechanical resolver

export type MechanicalResolution =
  | { readonly ok: true; readonly content: string; readonly strategy: "json-3way" | "identical" | "imports" }
  | { readonly ok: false; readonly reason: string };

const hasCrlf = (text: string): boolean => text.includes("\r\n");
const toLf = (text: string): string => text.replace(/\r\n/g, "\n");
const restoreLineEndings = (text: string, useCrlf: boolean): string => (useCrlf ? text.replace(/\n/g, "\r\n") : text);

const isPlainJsonObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const stableJsonValue = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(stableJsonValue).join(",")}]`;
  if (isPlainJsonObject(v)) {
    const keys = Object.keys(v).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonValue(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
};

const mergeJsonObjects = (
  base: Record<string, unknown>,
  ours: Record<string, unknown>,
  theirs: Record<string, unknown>,
  path: string,
): { readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false; readonly reason: string } => {
  const out = Object.create(null) as Record<string, unknown>;
  const keys = new Set([...Object.keys(theirs), ...Object.keys(ours), ...Object.keys(base)]);
  for (const key of keys) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      return { ok: false, reason: `refusing unsafe JSON key "${key}"` };
    }
    const inBase = Object.prototype.hasOwnProperty.call(base, key);
    const inOurs = Object.prototype.hasOwnProperty.call(ours, key);
    const inTheirs = Object.prototype.hasOwnProperty.call(theirs, key);
    const bVal = base[key];
    const oVal = ours[key];
    const tVal = theirs[key];
    const oEqT = inOurs === inTheirs && (!inOurs || stableJsonValue(oVal) === stableJsonValue(tVal));
    if (oEqT) {
      if (inOurs) out[key] = oVal;
      continue;
    }
    const oEqB = inOurs === inBase && (!inOurs || stableJsonValue(oVal) === stableJsonValue(bVal));
    if (oEqB) {
      if (inTheirs) out[key] = tVal;
      continue;
    }
    const tEqB = inTheirs === inBase && (!inTheirs || stableJsonValue(tVal) === stableJsonValue(bVal));
    if (tEqB) {
      if (inOurs) out[key] = oVal;
      continue;
    }
    if (inBase && inOurs && inTheirs && isPlainJsonObject(bVal) && isPlainJsonObject(oVal) && isPlainJsonObject(tVal)) {
      const nested = mergeJsonObjects(bVal, oVal, tVal, path === "" ? key : `${path}.${key}`);
      if (!nested.ok) return nested;
      out[key] = nested.value;
      continue;
    }
    return { ok: false, reason: `JSON key conflict at "${path === "" ? key : `${path}.${key}`}"` };
  }
  return { ok: true, value: out };
};

const detectJsonIndent = (text: string): string | number => {
  for (const line of toLf(text).split("\n")) {
    const m = /^(\s+)"/.exec(line);
    if (m !== null && m[1] !== undefined) return m[1];
  }
  return 2;
};

/** Exact, fail-closed 3-way JSON object merge (never guesses on same-key divergence or arrays; preserves CRLF). */
export const resolveJson3Way = (baseText: string, oursText: string, theirsText: string): MechanicalResolution => {
  const useCrlf = hasCrlf(oursText) || hasCrlf(theirsText);
  let base: unknown;
  let ours: unknown;
  let theirs: unknown;
  try {
    base = JSON.parse(baseText);
    ours = JSON.parse(oursText);
    theirs = JSON.parse(theirsText);
  } catch {
    return { ok: false, reason: "conflicted JSON could not be parsed cleanly" };
  }
  if (!isPlainJsonObject(base) || !isPlainJsonObject(ours) || !isPlainJsonObject(theirs)) {
    return { ok: false, reason: "JSON 3-way merge only supports plain root objects" };
  }
  const merged = mergeJsonObjects(base, ours, theirs, "");
  if (!merged.ok) return merged;
  const indent = detectJsonIndent(oursText);
  const trailingNewline = oursText.endsWith("\n") || theirsText.endsWith("\n") ? "\n" : "";
  const content = restoreLineEndings(`${JSON.stringify(merged.value, null, indent)}${trailingNewline}`, useCrlf);
  if (CONFLICT_MARKER_LINE.test(content)) {
    return { ok: false, reason: "merged JSON contains conflict marker sequence" };
  }
  return { ok: true, content, strategy: "json-3way" };
};

type ImportLang = "js" | "python" | "rust" | "go" | "swift" | "c" | "unknown";

const importLangForPath = (filePath: string | undefined): ImportLang => {
  if (filePath === undefined) return "js";
  const ext = (filePath.toLowerCase().split(".").at(-1) ?? "").trim();
  if (["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"].includes(ext)) return "js";
  if (ext === "py") return "python";
  if (ext === "rs") return "rust";
  if (ext === "go") return "go";
  if (ext === "swift") return "swift";
  if (["c", "h", "cc", "cpp", "cxx", "hpp", "hh"].includes(ext)) return "c";
  return "unknown";
};

const JS_IMPORT_EXPORT_LINE =
  /^\s*(?:import\s+(?:type\s+)?(?:["'][^"']+["']|(?:[A-Za-z_$][\w$]*|\*\s+as\s+[A-Za-z_$][\w$]*|\{[^}]*\})(?:\s*,\s*(?:\*\s+as\s+[A-Za-z_$][\w$]*|\{[^}]*\}))?\s+from\s+["'][^"']+["'])|export\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\})\s+from\s+["'][^"']+["'])\s*;?\s*$/;
const PY_IMPORT_LINE =
  /^\s*(?:import\s+[A-Za-z_][\w.]*(?:\s+as\s+[A-Za-z_]\w*)?(?:\s*,\s*[A-Za-z_][\w.]*(?:\s+as\s+[A-Za-z_]\w*)?)*|from\s+\.*[A-Za-z_][\w.]*\s+import\s+[A-Za-z_*][\w*]*(?:\s+as\s+[A-Za-z_]\w*)?(?:\s*,\s*[A-Za-z_]\w*(?:\s+as\s+[A-Za-z_]\w*)?)*)\s*$/;
const RUST_USE_LINE = /^\s*(?:pub\s+)?use\s+[A-Za-z_][\w:{}*,\s]*;\s*$/;
const GO_IMPORT_LINE = /^\s*(?:(?:[A-Za-z_]\w*|\.|_)\s+)?"[A-Za-z0-9_./-]+"(?:\s*\/\/.*)?\s*$/;
const SWIFT_IMPORT_LINE = /^\s*(?:@(?:testable|preconcurrency)\s+)?import\s+(?:(?:typealias|struct|class|enum|protocol|let|var|func)\s+)?[A-Za-z_][\w.]*\s*$/;
const C_INCLUDE_LINE = /^\s*#include\s+(?:<[^>"]+>|"[^>"]+")\s*$/;

const matchesSingleLineImport = (line: string, lang: ImportLang): boolean => {
  if (line.includes("/*") || line.includes("*/")) return false;
  switch (lang) {
    case "js":
      return JS_IMPORT_EXPORT_LINE.test(line);
    case "python":
      return PY_IMPORT_LINE.test(line);
    case "rust":
      return RUST_USE_LINE.test(line);
    case "go":
      return GO_IMPORT_LINE.test(line);
    case "swift":
      return SWIFT_IMPORT_LINE.test(line);
    case "c":
      return C_INCLUDE_LINE.test(line);
    default:
      return false;
  }
};

const isImportBlockForLang = (lines: ReadonlyArray<string>, lang: ImportLang): boolean => {
  if (lang === "unknown") return false;
  const nonEmpty = lines.filter((l) => l.trim() !== "");
  return nonEmpty.length > 0 && nonEmpty.every((l) => matchesSingleLineImport(l, lang));
};

const extractImportedNames = (lines: ReadonlyArray<string>, lang: ImportLang): Set<string> => {
  const names = new Set<string>();
  for (const raw of lines) {
    const line = raw.trim();
    if (line === "") continue;
    if (lang === "js") {
      const brace = /\{\s*([^}]+)\s*\}/.exec(line);
      if (brace?.[1] !== undefined) {
        for (const part of brace[1].split(",")) {
          const clean = part.trim().replace(/^type\s+/, "");
          const alias = /\bas\s+([A-Za-z_$][\w$]*)$/.exec(clean);
          const name = alias?.[1] ?? /^([A-Za-z_$][\w$]*)/.exec(clean)?.[1];
          if (name) names.add(name);
        }
      }
      const defImp = /^import\s+(?:type\s+)?([A-Za-z_$][\w$]*)\s*(?:,|\bfrom\b)/.exec(line);
      if (defImp?.[1]) names.add(defImp[1]);
      const nsImp = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(line);
      if (nsImp?.[1]) names.add(nsImp[1]);
    } else if (lang === "python") {
      const fromM = /^from\s+\S+\s+import\s+(.+)$/.exec(line);
      if (fromM?.[1]) {
        for (const part of fromM[1].split(",")) {
          const alias = /\bas\s+([A-Za-z_]\w*)$/.exec(part.trim());
          const name = alias?.[1] ?? /^([A-Za-z_*]\w*)/.exec(part.trim())?.[1];
          if (name) names.add(name);
        }
      } else {
        const impM = /^import\s+(.+)$/.exec(line);
        if (impM?.[1]) {
          for (const part of impM[1].split(",")) {
            const alias = /\bas\s+([A-Za-z_]\w*)$/.exec(part.trim());
            const name = alias?.[1] ?? /^([A-Za-z_]\w*)/.exec(part.trim())?.[1];
            if (name) names.add(name);
          }
        }
      }
    } else if (lang === "rust") {
      const brace = /\{\s*([^}]+)\s*\}/.exec(line);
      if (brace?.[1]) {
        for (const part of brace[1].split(",")) {
          const alias = /\bas\s+([A-Za-z_]\w*)$/.exec(part.trim());
          const leaf = alias?.[1] ?? part.trim().split("::").at(-1)?.trim();
          if (leaf) names.add(leaf);
        }
      } else {
        const clean = line.replace(/;\s*$/, "");
        const alias = /\bas\s+([A-Za-z_]\w*)$/.exec(clean);
        const leaf = alias?.[1] ?? clean.split("::").at(-1)?.trim();
        if (leaf) names.add(leaf);
      }
    } else if (lang === "go") {
      const m = /^(?:([A-Za-z_]\w*|\.|_)\s+)?"([^"]+)"/.exec(line);
      if (m !== null) {
        const alias = m[1];
        const pkgPath = m[2] ?? "";
        const bound = alias && alias !== "_" ? alias : pkgPath.split("/").at(-1) ?? pkgPath;
        if (bound) names.add(bound);
      }
    } else if (lang === "swift") {
      const m = /\bimport\s+(?:(?:typealias|struct|class|enum|protocol|let|var|func)\s+)?([A-Za-z_][\w.]*)/.exec(line);
      if (m?.[1]) names.add(m[1]);
    }
  }
  return names;
};

const setsIntersect = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  for (const v of a) {
    if (b.has(v)) return true;
  }
  return false;
};

const dedupePreserveOrder = (lines: ReadonlyArray<string>): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const key = line.trim();
    if (key === "") {
      out.push(line);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(line);
  }
  return out;
};

/**
 * Deterministically resolves mechanical diff3 conflict hunks produced by `git merge-file -p --diff3`.
 *
 * Accepts ONLY (hardened against B1, M4, m2):
 *   1. Identical edits on both sides (`ours === theirs`).
 *   2. Pure dual insertions (`base === ""`) of single-line import/re-export statements gated by file
 *      extension, with zero local binding collisions.
 *
 * General multi-line code blocks are NEVER concatenated automatically (prevents silent structural
 * corruption such as dropped braces, duplicate returns, or unbalanced comments/templates).
 */
export const resolveDiff3MechanicalText = (diff3Text: string, filePath?: string): MechanicalResolution => {
  const useCrlf = hasCrlf(diff3Text);
  const normalized = toLf(diff3Text);
  const hadTrailingNewline = normalized.endsWith("\n");
  const lines = (hadTrailingNewline ? normalized.slice(0, -1) : normalized).split("\n");
  const lang = importLangForPath(filePath);
  const out: string[] = [];
  let sawImports = false;
  let sawIdentical = false;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (/^<{7}(?:\s|$)/.test(line)) {
      const ours: string[] = [];
      const base: string[] = [];
      const theirs: string[] = [];
      let state: "ours" | "base" | "theirs" = "ours";
      let sawBaseMarker = false;
      let closed = false;
      i += 1;
      while (i < lines.length) {
        const cur = lines[i]!;
        if (/^<{7}(?:\s|$)/.test(cur)) {
          return { ok: false, reason: "nested conflict markers are not auto-resolvable" };
        }
        if (/^\|{7}(?:\s|$)/.test(cur)) {
          if (state !== "ours") return { ok: false, reason: "malformed diff3 conflict block" };
          sawBaseMarker = true;
          state = "base";
          i += 1;
          continue;
        }
        if (/^={7}(?:\s|$)/.test(cur)) {
          if (state !== "base") return { ok: false, reason: "missing diff3 ancestor section" };
          state = "theirs";
          i += 1;
          continue;
        }
        if (/^>{7}(?:\s|$)/.test(cur)) {
          if (state !== "theirs") return { ok: false, reason: "malformed conflict end marker" };
          closed = true;
          i += 1;
          break;
        }
        if (state === "ours") ours.push(cur);
        else if (state === "base") base.push(cur);
        else theirs.push(cur);
        i += 1;
      }
      if (!closed || !sawBaseMarker) {
        return { ok: false, reason: "unclosed or non-diff3 conflict block" };
      }

      // Case 1: identical edits on both sides.
      if (ours.join("\n").trimEnd() === theirs.join("\n").trimEnd()) {
        out.push(...ours);
        sawIdentical = true;
        continue;
      }

      // Case 2: pure dual insertion (empty ancestor) of single-line import/re-export lines.
      const baseNonEmpty = base.some((l) => l.trim() !== "");
      if (baseNonEmpty || ours.every((l) => l.trim() === "") || theirs.every((l) => l.trim() === "")) {
        return { ok: false, reason: "overlapping edit on existing lines requires review" };
      }

      if (isImportBlockForLang(ours, lang) && isImportBlockForLang(theirs, lang)) {
        const theirsNames = extractImportedNames(theirs, lang);
        const uniqueOurs = ours.filter((l) => !theirs.some((t) => t.trim() === l.trim()));
        const uniqueOursNames = extractImportedNames(uniqueOurs, lang);
        if (setsIntersect(uniqueOursNames, theirsNames)) {
          return { ok: false, reason: "conflicting import bindings for the same identifier" };
        }
        out.push(...dedupePreserveOrder([...theirs, ...ours]));
        sawImports = true;
        continue;
      }

      return { ok: false, reason: "non-import dual insertion requires review" };
    }
    if (/^(?:\|{7}|={7}|>{7})(?:\s|$)/.test(line)) {
      return { ok: false, reason: "stray conflict marker outside conflict block" };
    }
    out.push(line);
    i += 1;
  }

  const content = restoreLineEndings(`${out.join("\n")}${hadTrailingNewline ? "\n" : ""}`, useCrlf);
  if (CONFLICT_MARKER_LINE.test(content)) {
    return { ok: false, reason: "conflict markers remain after mechanical resolution" };
  }
  const strategy = sawImports ? "imports" : sawIdentical ? "identical" : "imports";
  return { ok: true, content, strategy };
};

/** Entry point combining structured 3-way JSON merge and diff3 mechanical text resolution. */
export const resolveMechanicalConflictText = (p: {
  readonly filePath: string;
  readonly baseText: string;
  readonly oursText: string;
  readonly theirsText: string;
  readonly diff3Text: string;
}): MechanicalResolution => {
  if (p.filePath.toLowerCase().endsWith(".json")) {
    return resolveJson3Way(p.baseText, p.oursText, p.theirsText);
  }
  return resolveDiff3MechanicalText(p.diff3Text, p.filePath);
};

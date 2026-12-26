import { mkdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, normalize, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { realpathOrSelf } from "../sandbox/policy.js";

/*
 * Board Workflow v2.1 — Phase 5: Signature-Only Holdout View & Tamper-Proof Hidden Checks.
 *
 * Hardened against B6 & m4:
 *   1. `extractSignatureOnlyView`: preserves multi-line type/interface/struct/enum definitions for
 *      compilation while stripping single-line arrow/const implementations so logic never leaks.
 *   2. `assertHiddenDirSafe`: resolves symlinks & case-folding (`realpathOrSelf`) and enforces that
 *      `hiddenDir` lies STRICTLY inside `dataDir` (a sandbox `denyRead`+`denyWrite` root) and
 *      STRICTLY outside both `repoRoot` and `cardWorktree`!
 *   3. `sanitizeHiddenCheckOutput`: scrubs lexical paths, realpaths, `file://` URIs, slash/case
 *      variants, AND test-runner code frames (`12 | expect(...)`) so hidden check source never leaks.
 *   4. `loadHiddenChecks`: fails closed on corrupt `checks.json` and validates `timeoutMs` (m4).
 */

const MULTI_LINE_TYPE_HEADER = /^\s*(?:export\s+)?(?:declare\s+)?(?:interface|type|enum)\s+\w+|^\s*pub(?:\([^)]*\))?\s+(?:struct|enum|trait)\s+\w+|^\s*type\s+[A-Z]\w*\s+(?:struct|interface)\b/;
const CALLABLE_SIGNATURE = [
  /^\s*export\s+(?:async\s+)?(?:function|class)\s+\w+/,
  /^\s*export\s+const\s+\w+/,
  /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|const)\s+\w+/,
  /^\s*func\s+(?:\([^)]+\)\s+)?[A-Z]\w*/,
  /^\s*(?:async\s+)?(?:def|class)\s+[A-Za-z]\w*/,
  /^\s*public\s+(?:final\s+|static\s+|async\s+)?(?:func|struct|class|enum|protocol|interface|record|[A-Za-z_]\w*)/,
];

/**
 * Strips implementation bodies from source text (including single-line arrow/const initializers)
 * while preserving public type/interface/struct definitions and callable signatures (B6).
 */
export const extractSignatureOnlyView = (relPath: string, sourceText: string): string => {
  const out: string[] = [`// Signature-only view of ${relPath} (bodies omitted)`];
  const lines = sourceText.split("\n");
  let insideTypeBlock = false;
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (insideTypeBlock) {
      out.push(line);
      for (const ch of line) {
        if (ch === "{") braceDepth += 1;
        else if (ch === "}") braceDepth -= 1;
      }
      if (braceDepth <= 0) insideTypeBlock = false;
      continue;
    }

    if (MULTI_LINE_TYPE_HEADER.test(line)) {
      out.push(line);
      let delta = 0;
      for (const ch of line) {
        if (ch === "{") delta += 1;
        else if (ch === "}") delta -= 1;
      }
      if (delta > 0) {
        insideTypeBlock = true;
        braceDepth = delta;
      }
      continue;
    }

    if (!CALLABLE_SIGNATURE.some((re) => re.test(line))) continue;

    // Strip single-line arrow/const/function implementations so no internal expressions leak (B6).
    let clean = line;
    if (/^\s*export\s+const\s+\w+/.test(clean)) {
      const arrowIdx = clean.indexOf("=>");
      if (arrowIdx !== -1) {
        clean = `${clean.slice(0, arrowIdx + 2)} /* body omitted */`;
      } else {
        const eqIdx = clean.indexOf("=");
        if (eqIdx !== -1) clean = `${clean.slice(0, eqIdx + 1)} /* value omitted */`;
      }
    } else {
      clean = clean
        .replace(/=>\s*.*$/, "=> /* body omitted */")
        .replace(/\{.*$/, "{ /* body omitted */ }")
        .replace(/^(\s*(?:async\s+)?(?:def|class)\s+[^:]+:).*$/, "$1 # body omitted");
    }
    out.push(clean);
  }
  return out.join("\n");
};

export interface HiddenCheckDef {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly timeoutMs?: number;
}

export interface HiddenCheckOutcome {
  readonly id: string;
  readonly label: string;
  readonly passed: boolean;
  readonly durationMs: number;
  /** Sanitized behavioral summary shown to the agent (never includes hidden script path or source). */
  readonly sanitizedSummary: string;
}

const foldPath = (p: string): string =>
  process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p;

const isPathInside = (child: string, parent: string): boolean => {
  const rel = relative(foldPath(parent), foldPath(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/**
 * Validates via `realpathOrSelf` + case-folding that `hiddenDir` lies STRICTLY outside both
 * `repoRoot` and `cardWorktree`, AND (when `dataDir` is supplied) strictly inside `dataDir`
 * (which Aftermath's sandbox policy blocks from both reads and writes, B6).
 */
export const assertHiddenDirOutsideRepo = (p: {
  readonly hiddenDir: string;
  readonly repoRoot: string;
  readonly cardWorktree: string;
  /** When supplied, enforces that `hiddenDir` sits inside a sandbox-denied `dataDir` root. */
  readonly dataDir?: string;
}): { readonly safe: true; readonly resolved: string } | { readonly safe: false; readonly reason: string } => {
  const hidden = realpathOrSelf(resolve(p.hiddenDir));
  const repo = realpathOrSelf(resolve(p.repoRoot));
  const wt = realpathOrSelf(resolve(p.cardWorktree));

  if (isPathInside(hidden, repo)) {
    return { safe: false, reason: "hidden checks directory must lie outside the repository checkout" };
  }
  if (isPathInside(hidden, wt)) {
    return { safe: false, reason: "hidden checks directory must lie outside the card worktree" };
  }
  if (p.dataDir !== undefined) {
    const data = realpathOrSelf(resolve(p.dataDir));
    if (!isPathInside(hidden, data)) {
      return { safe: false, reason: "hidden checks directory must reside inside sandbox-denied dataDir" };
    }
  }
  return { safe: true, resolved: hidden };
};

/** Code-frame lines printed by Vitest/Jest/Pytest/Go that expose hidden test source code (B6). */
const CODE_FRAME_LINE = /^\s*(?:>\s*)?\d+\s*\|.*$/;

const replaceCaseInsensitive = (text: string, needle: string, replacement: string): string => {
  if (needle === "") return text;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(escaped, "gi"), replacement);
};

/**
 * Scrubs lexical paths, resolved realpaths, `file://` URIs, slash variants, AND source code-frame
 * lines from hidden check output so agents receive only actionable behavioral failure info (B6).
 */
export const sanitizeHiddenCheckOutput = (output: string, hiddenDir: string, maxChars = 1_200): string => {
  const lexical = resolve(hiddenDir);
  const real = realpathOrSelf(lexical);
  const normalized = normalize(hiddenDir);
  const variants = [
    pathToFileURL(real).href,
    pathToFileURL(lexical).href,
    real,
    real.replace(/\\/g, "/"),
    lexical,
    lexical.replace(/\\/g, "/"),
    normalized,
    normalized.replace(/\\/g, "/"),
  ].sort((a, b) => b.length - a.length);

  let text = output;
  for (const v of variants) {
    text = replaceCaseInsensitive(text, v, "<hidden-check>");
  }

  // Strip source-code frames (`12 | expect(...)`) that would leak hidden test assertions.
  const filteredLines = text
    .split("\n")
    .filter((line) => !CODE_FRAME_LINE.test(line));
  let cleaned = filteredLines.join("\n").trim();
  if (cleaned.length > maxChars) cleaned = `${cleaned.slice(0, maxChars)}…`;
  return cleaned;
};

export type LoadHiddenChecksResult =
  | { readonly ok: true; readonly checks: ReadonlyArray<HiddenCheckDef> }
  | { readonly ok: false; readonly error: string };

/** Loads and validates owner-defined hidden check specs from `<hiddenDir>/checks.json` (fail-closed, m4). */
export const loadHiddenChecks = async (hiddenDir: string): Promise<LoadHiddenChecksResult> => {
  const manifestPath = join(hiddenDir, "checks.json");
  const exists = await stat(manifestPath).then(
    () => true,
    () => false,
  );
  if (!exists) return { ok: true, checks: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch {
    return { ok: false, error: "hidden checks.json is not valid JSON" };
  }
  if (!Array.isArray(parsed)) return { ok: false, error: "hidden checks.json root must be an array" };

  const checks: HiddenCheckDef[] = [];
  for (const [i, item] of parsed.entries()) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return { ok: false, error: `hidden checks[${i}] must be an object` };
    }
    const r = item as Record<string, unknown>;
    if (typeof r.id !== "string" || r.id.trim() === "") return { ok: false, error: `hidden checks[${i}].id is required` };
    if (typeof r.label !== "string" || r.label.trim() === "") return { ok: false, error: `hidden checks[${i}].label is required` };
    if (typeof r.command !== "string" || r.command.trim() === "") return { ok: false, error: `hidden checks[${i}].command is required` };
    if (r.timeoutMs !== undefined && (typeof r.timeoutMs !== "number" || !Number.isInteger(r.timeoutMs) || r.timeoutMs < 1_000)) {
      return { ok: false, error: `hidden checks[${i}].timeoutMs must be an integer >= 1000` };
    }
    checks.push({
      id: r.id.trim(),
      label: r.label.trim(),
      command: r.command.trim(),
      ...(typeof r.timeoutMs === "number" ? { timeoutMs: r.timeoutMs } : {}),
    });
  }
  return { ok: true, checks };
};

export const ensureHiddenChecksDir = async (hiddenDir: string): Promise<void> => {
  await mkdir(hiddenDir, { recursive: true });
};

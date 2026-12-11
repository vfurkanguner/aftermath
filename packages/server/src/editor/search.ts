import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { EDITOR_HIDDEN_NAMES, EDITOR_MAX_FILE_BYTES, EDITOR_MAX_MATCHES, EDITOR_MAX_QUERY, type EditorMatch } from "@aftermath/contracts";
import { claudeExecutablePath } from "@aftermath/agent-claude";
import { childPath, childPathDirs } from "../login-path.js";
import { refused } from "./files.js";
import { type Checkout, decodeText, resolveIn } from "./paths.js";

/*
 * Project search for the Editor (2026-12-10): ripgrep over the checkout, `.gitignore` respected,
 * the hidden folders skipped. `rg` from the owner's PATH, else the Claude CLI the app ships (it is
 * ripgrep when started as `rg`, as Claude Code's own shell does), else a plain scan of the files
 * quick open lists. At most `EDITOR_MAX_MATCHES` matches; killed after `SEARCH_TIMEOUT_MS`.
 */

export const SEARCH_TIMEOUT_MS = 15_000;
/** A match line is cut to this many characters. */
export const MATCH_TEXT_MAX = 300;

export interface SearchQuery {
  readonly query: string;
  readonly regex: boolean;
  readonly caseSensitive: boolean;
}

export interface SearchResult {
  readonly matches: EditorMatch[];
  readonly truncated: boolean;
}

/** How to start ripgrep: the binary and the `argv0` it must see. */
export interface RgCommand {
  readonly file: string;
  readonly argv0: string;
}

const executable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export const findRipgrep = (): RgCommand | null => {
  for (const dir of childPathDirs()) {
    const candidate = join(dir, "rg");
    if (executable(candidate)) return { file: candidate, argv0: "rg" };
  }
  const claude = claudeExecutablePath();
  if (claude !== undefined && executable(claude)) return { file: claude, argv0: "rg" };
  return null;
};

/**
 * A regex's syntax is not checked here: ripgrep runs Rust regex (`(?i)` yes, look-behind no), so
 * a JavaScript check would refuse good patterns and pass bad ones. rg's own error comes back
 * (`rgErrorText`), and the scan without ripgrep takes no regex at all.
 */
export const checkQuery = (q: SearchQuery): void => {
  if (q.query.trim() === "") throw refused("bad-query", "Type something to search for");
  if (q.query.length > EDITOR_MAX_QUERY) throw refused("bad-query", "The search is too long");
};

/** rg's stderr as one short line: a regex parse error says what is wrong with the pattern. */
export const rgErrorText = (stderr: string, root: string): string => {
  const lines = stderr.split("\n").map((l) => l.trim());
  if (lines[0]?.startsWith("regex parse error") === true) {
    const why = lines.find((l) => l.startsWith("error:"))?.slice("error:".length).trim();
    return why === undefined || why === "" ? "That is not a valid regular expression" : `Not a valid regular expression: ${why}`.slice(0, 200);
  }
  return lines[0]?.replace(root, ".").slice(0, 200) || "Search failed";
};

const cut = (text: string): string => {
  const line = text.replace(/\r?\n$/, "");
  return line.length > MATCH_TEXT_MAX ? `${line.slice(0, MATCH_TEXT_MAX)}…` : line;
};

/** One `rg --json` line as a match, or null (begin/end/summary/context lines). */
export const parseRgLine = (line: string): EditorMatch | null => {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof msg !== "object" || msg === null || (msg as { type?: unknown }).type !== "match") return null;
  const data = (msg as { data?: Record<string, unknown> }).data;
  const path = (data?.path as { text?: unknown } | undefined)?.text;
  const lineText = (data?.lines as { text?: unknown } | undefined)?.text;
  const lineNumber = data?.line_number;
  if (typeof path !== "string" || typeof lineText !== "string" || typeof lineNumber !== "number") return null;
  const sub = Array.isArray(data?.submatches) ? (data.submatches[0] as { start?: unknown } | undefined) : undefined;
  const byteStart = typeof sub?.start === "number" ? sub.start : 0;
  // rg's offsets are bytes; the editor counts characters.
  const column = Buffer.from(lineText, "utf8").subarray(0, byteStart).toString("utf8").length + 1;
  return { path: path.replace(/^\.\//, ""), line: lineNumber, column, text: cut(lineText) };
};

export const rgArgs = (q: SearchQuery): string[] => [
  "--json",
  "--line-number",
  "--column",
  "--hidden",
  "--max-columns",
  "2000",
  "--max-filesize",
  String(EDITOR_MAX_FILE_BYTES),
  ...EDITOR_HIDDEN_NAMES.flatMap((name) => ["--glob", `!${name}`]),
  q.caseSensitive ? "--case-sensitive" : "--ignore-case",
  ...(q.regex ? [] : ["--fixed-strings"]),
  "--regexp",
  q.query,
  "--",
  ".",
];

export const searchWithRipgrep = (co: Checkout, q: SearchQuery, rg: RgCommand): Promise<SearchResult> =>
  new Promise((resolve, reject) => {
    const child = spawn(rg.file, rgArgs(q), {
      cwd: co.root,
      argv0: rg.argv0,
      env: { PATH: childPath(), HOME: process.env.HOME ?? "", LANG: "C.UTF-8" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const matches: EditorMatch[] = [];
    let truncated = false;
    let rest = "";
    let stderr = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const kill = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Gone.
      }
    };
    const timer = setTimeout(() => {
      truncated = true;
      kill();
      finish(() => resolve({ matches, truncated }));
    }, SEARCH_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (settled) return;
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const m = parseRgLine(line);
        if (m === null) continue;
        if (matches.length >= EDITOR_MAX_MATCHES) {
          truncated = true;
          kill();
          return finish(() => resolve({ matches, truncated }));
        }
        matches.push(m);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 4_000) stderr += chunk;
    });
    child.on("error", () => finish(() => reject(refused("io", "Search could not start"))));
    child.on("close", (code) => {
      // 0: matches, 1: none; 2: an error (some files unreadable still gives results).
      if (code === 0 || code === 1 || matches.length > 0) finish(() => resolve({ matches, truncated }));
      else finish(() => reject(refused("bad-query", rgErrorText(stderr, co.root))));
    });
  });

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Without ripgrep: each listed file (text, within the size cap) scanned line by line, for the
 * text as typed only. An owner's regex would run on the server's own thread, where one runaway
 * pattern (`(a+)+$`) blocks every other request and no deadline can stop it.
 */
export const searchByScan = async (co: Checkout, q: SearchQuery, files: ReadonlyArray<string>): Promise<SearchResult> => {
  if (q.regex) throw refused("bad-query", "Regular-expression search needs ripgrep (rg), which was not found");
  const pattern = new RegExp(escapeRegExp(q.query), q.caseSensitive ? "u" : "iu");
  const matches: EditorMatch[] = [];
  const deadline = Date.now() + SEARCH_TIMEOUT_MS;
  for (const path of files) {
    if (Date.now() > deadline) return { matches, truncated: true };
    const r = resolveIn(co, path);
    if (!r.ok) continue;
    const bytes = await readFile(r.abs).catch(() => null);
    if (bytes === null || bytes.length > EDITOR_MAX_FILE_BYTES) continue;
    const text = decodeText(bytes);
    if (text === null) continue;
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const at = lines[i]!.search(pattern);
      if (at < 0) continue;
      if (matches.length >= EDITOR_MAX_MATCHES) return { matches, truncated: true };
      matches.push({ path, line: i + 1, column: at + 1, text: cut(lines[i]!) });
    }
  }
  return { matches, truncated: false };
};

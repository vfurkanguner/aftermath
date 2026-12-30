import { appendFileSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { appFolders } from "@aftermath/contracts";

/*
 * Owner 2026-12-16 (AFT-524): the desktop app's server kept no log at all, so the night a card's
 * `board_run_e2e` waited four whole turns for a test slot, what held the slot could not be named
 * after the fact. The server's own output (its `[server] …` lines: test slot grants, waits,
 * releases and leaks, main's batch, the dispatcher's hold) is now also written to
 * `~/Library/Logs/Aftermath/server.log`: a few MB, rotated, kept for 7 days. Every line is
 * timestamped, cut to `SERVER_LOG_LINE_MAX` and has its secrets masked (`redactLogLine`); the
 * server never prints a prompt. Writing it never breaks the server: a failed write is dropped.
 */

export const SERVER_LOG_FILE = "server.log";
/** The live file is rotated past this size. */
export const SERVER_LOG_MAX_BYTES = 4 * 1024 * 1024;
/** Rotated files older than this are deleted. */
export const SERVER_LOG_KEEP_MS = 7 * 24 * 60 * 60_000;
/** No more rotated files than this, whatever their age (a burst never fills the disk). */
export const SERVER_LOG_ROTATED_MAX = 10;
/** A longer line is cut (a dump is never the log's job). */
export const SERVER_LOG_LINE_MAX = 2_000;

/** `~/Library/Logs/Aftermath`: where macOS's Console looks for an app's logs; elsewhere the system's own folder (`appFolders`). */
export const serverLogDir = (home: string = homedir(), platform: string = process.platform): string => join(appFolders(platform, process.env, home, join).logs, "Aftermath");

const ROTATED = /^server-\d{8}T\d{6}(?:-\d+)?\.log$/;

/** The secrets a line may carry, masked: API keys, tokens, bearer headers, JWTs, `key=value` secrets. */
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, "sk-ant-[redacted]"],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, "sk-[redacted]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, "gh_[redacted]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "github_pat_[redacted]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "xox-[redacted]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "AKIA[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, "[jwt redacted]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  [
    /\b((?:access_|refresh_|id_|account|session|auth|api|data)?[_-]?(?:token|secret|password|passwd|api[_-]?key|apikey|authorization|cookie|key))(["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi,
    "$1$2[redacted]",
  ],
];

/** `line` with every secret it carries masked. */
export const redactLogLine = (line: string): string => {
  let out = line;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
};

/** A log line as written: its time, its text cut to `SERVER_LOG_LINE_MAX`, secrets masked. */
export const formatLogLine = (line: string, nowMs: number): string => {
  const cut = line.length > SERVER_LOG_LINE_MAX ? `${line.slice(0, SERVER_LOG_LINE_MAX)} …(cut)` : line;
  return `${new Date(nowMs).toISOString()} ${redactLogLine(cut)}\n`;
};

const stampOf = (nowMs: number): string => new Date(nowMs).toISOString().replace(/[-:]/g, "").slice(0, 15);

export interface ServerLog {
  /** Writes `text`'s complete lines (a partial last line waits for its end). */
  readonly write: (text: string) => void;
  /** Writes what is buffered, ended or not. */
  readonly flush: () => void;
  readonly path: string;
}

/**
 * The server log in `dir` (made if missing). Rotated past `maxBytes` (`server-<time>.log`); rotated
 * files past `keepMs` old, or beyond `SERVER_LOG_ROTATED_MAX`, are deleted at open and at each
 * rotation. Null when the folder cannot be made.
 */
export const openServerLog = (p: {
  readonly dir: string;
  readonly maxBytes?: number;
  readonly keepMs?: number;
  readonly now?: () => number;
}): ServerLog | null => {
  const maxBytes = p.maxBytes ?? SERVER_LOG_MAX_BYTES;
  const keepMs = p.keepMs ?? SERVER_LOG_KEEP_MS;
  const now = p.now ?? Date.now;
  const path = join(p.dir, SERVER_LOG_FILE);
  try {
    mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }
  const prune = () => {
    try {
      const rotated = readdirSync(p.dir)
        .filter((name) => ROTATED.test(name))
        .map((name) => ({ name, mtimeMs: statSync(join(p.dir, name)).mtimeMs }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      rotated.forEach((f, i) => {
        if (i >= SERVER_LOG_ROTATED_MAX || now() - f.mtimeMs > keepMs) unlinkSync(join(p.dir, f.name));
      });
    } catch {
      // A prune that fails is tried again at the next rotation.
    }
  };
  let size = 0;
  try {
    size = statSync(path).size;
  } catch {
    size = 0;
  }
  prune();
  const rotate = () => {
    try {
      let target = join(p.dir, `server-${stampOf(now())}.log`);
      for (let n = 1; ; n += 1) {
        try {
          statSync(target);
          target = join(p.dir, `server-${stampOf(now())}-${n}.log`);
        } catch {
          break;
        }
      }
      renameSync(path, target);
    } catch {
      // Not rotated: the live file keeps growing until the next try.
    }
    size = 0;
    prune();
  };
  const append = (text: string) => {
    try {
      if (size > 0 && size + Buffer.byteLength(text) > maxBytes) rotate();
      appendFileSync(path, text, { mode: 0o600 });
      size += Buffer.byteLength(text);
    } catch {
      // Dropped: the log never breaks the server.
    }
  };
  let pending = "";
  const write = (text: string) => {
    pending += text;
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    // The buffered partial line never grows without bound.
    if (pending.length > SERVER_LOG_LINE_MAX * 2) {
      lines.push(pending);
      pending = "";
    }
    const at = now();
    const out = lines.filter((l) => l.trim() !== "").map((l) => formatLogLine(l, at));
    if (out.length > 0) append(out.join(""));
  };
  const flush = () => {
    if (pending.trim() !== "") append(formatLogLine(pending, now()));
    pending = "";
  };
  return { write, flush, path };
};

type Writable = Pick<NodeJS.WriteStream, "write">;

/**
 * Tees every write of `streams` (the server's stdout and stderr) into `log`, as well as where it
 * went before. Returns the undo.
 */
export const teeToServerLog = (log: ServerLog, streams: ReadonlyArray<Writable> = [process.stdout, process.stderr]): (() => void) => {
  const undo: Array<() => void> = [];
  for (const stream of streams) {
    const original = stream.write;
    stream.write = function (this: unknown, ...args: unknown[]): boolean {
      const chunk = args[0];
      try {
        log.write(typeof chunk === "string" ? chunk : chunk instanceof Uint8Array ? Buffer.from(chunk).toString("utf8") : String(chunk));
      } catch {
        // Never in the way of the write itself.
      }
      return Reflect.apply(original, this === undefined ? stream : this, args) as boolean;
    } as Writable["write"];
    undo.push(() => {
      stream.write = original;
    });
  }
  process.once("exit", () => log.flush());
  return () => {
    for (const u of undo) u();
    log.flush();
  };
};

/** Opens the server log under `dir` (default `serverLogDir()`) and tees stdout and stderr into it. */
export const installServerLog = (dir: string = serverLogDir()): ServerLog | null => {
  const log = openServerLog({ dir });
  if (log !== null) teeToServerLog(log);
  return log;
};

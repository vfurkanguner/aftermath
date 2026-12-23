import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { AgentSignInFailure, AgentSignInState, SignInAgent } from "@aftermath/contracts";
import { Effect } from "effect";
import { spawn as ptySpawn } from "node-pty";
import type { AccountServiceShape } from "./account-service.js";

/*
 * AFT-645: the agent's own sign-in on this machine, started by the owner from another of their
 * machines (a server reached over SSH): no terminal. The agent's CLI runs its login here in a PTY
 * (as Settings › Accounts' login terminal does, with the default account's env): Claude Code's
 * `claude auth login`, Codex's `codex login --device-auth`. Its output is read for the link to open
 * in the owner's browser (and Codex's device code); a login that asks for the code the browser
 * shows gets it pasted. The credentials it writes stay here, in this user's own agent config.
 *
 * States: started (the login runs; its link once printed), waiting-for-code, done (exit 0), failed.
 */

/** A login running: its output, its end, its input. */
export interface LoginProcess {
  readonly onData: (cb: (chunk: string) => void) => void;
  readonly onExit: (cb: (code: number) => void) => void;
  readonly write: (data: string) => void;
  readonly kill: () => void;
}

/** Starts `agent`'s login; `null` when its CLI cannot run here (not installed). */
export type SpawnLogin = (agent: SignInAgent) => Effect.Effect<LoginProcess | null>;

export interface AgentSignInShape {
  readonly start: (agent: SignInAgent) => Effect.Effect<AgentSignInState>;
  /** `null`: no such sign-in (it ended long ago, or never was). */
  readonly get: (id: string) => Effect.Effect<AgentSignInState | null>;
  readonly sendCode: (id: string, code: string) => Effect.Effect<AgentSignInState | null>;
}

/** A login nobody finishes is stopped after this. */
export const SIGN_IN_TIMEOUT_MS = 15 * 60_000;
/** `start` waits this long for the link before it answers (the dialog then reads it again). */
const FIRST_LINK_WAIT_MS = 8_000;
/** An ended sign-in is still told this long. */
const KEEP_ENDED_MS = 10 * 60_000;
const OUTPUT_MAX = 64 * 1024;
const DETAIL_MAX = 200;

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escapes are control characters.
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const URL_RE = /https:\/\/[^\s"'<>\u0007]+/;
/** Codex's device code (`ABCD-12345`), shown beside its link. */
const DEVICE_CODE_RE = /\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/;
/** A login asking for the code its page shows (Claude Code: "Paste code here if prompted >"). */
const PASTE_RE = /paste|enter (?:the |your )?(?:authorization )?code|authorization code/i;

/** What a login's output tells so far: its link, device code, and whether it asks for a code. Exported for tests. */
export const readLoginOutput = (agent: SignInAgent, raw: string): { url: string | null; deviceCode: string | null; asksForCode: boolean } => {
  const text = raw.replace(ANSI, "").replace(/\r/g, "\n");
  const url = URL_RE.exec(text)?.[0]?.replace(/[).,;]+$/, "") ?? null;
  const afterUrl = url === null ? "" : text.slice(text.indexOf(url) + url.length);
  const deviceCode = agent === "codex" ? (DEVICE_CODE_RE.exec(afterUrl)?.[1] ?? DEVICE_CODE_RE.exec(text)?.[1] ?? null) : null;
  return { url, deviceCode, asksForCode: agent !== "codex" && url !== null && PASTE_RE.test(text) };
};

const lastLine = (raw: string): string | null => {
  const lines = raw
    .replace(ANSI, "")
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const last = lines.at(-1);
  return last === undefined ? null : last.slice(0, DETAIL_MAX);
};

interface Session {
  readonly id: string;
  readonly agent: SignInAgent;
  state: AgentSignInState["state"];
  failure: AgentSignInFailure | null;
  output: string;
  proc: LoginProcess | null;
  endedAt: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  readonly waiters: Set<() => void>;
}

export interface AgentSignInConfig {
  readonly spawnLogin: SpawnLogin;
  /** After a login ends well: re-read the agent's account so a move's readiness check sees it. */
  readonly afterDone?: (agent: SignInAgent) => Effect.Effect<void>;
  readonly timeoutMs?: number;
  readonly firstLinkWaitMs?: number;
  readonly now?: () => number;
}

export const makeAgentSignIn = (config: AgentSignInConfig): AgentSignInShape => {
  const sessions = new Map<string, Session>();
  const now = config.now ?? Date.now;
  const timeoutMs = config.timeoutMs ?? SIGN_IN_TIMEOUT_MS;
  const firstLinkWaitMs = config.firstLinkWaitMs ?? FIRST_LINK_WAIT_MS;

  const view = (s: Session): AgentSignInState => {
    const read = readLoginOutput(s.agent, s.output);
    return {
      id: s.id,
      agent: s.agent,
      state: s.state,
      url: read.url,
      deviceCode: read.deviceCode,
      failure: s.failure,
      detail: s.state === "failed" && s.failure === "exited" ? lastLine(s.output) : null,
    };
  };
  const notify = (s: Session) => {
    for (const w of s.waiters) w();
    s.waiters.clear();
  };
  const end = (s: Session, state: "done" | "failed", failure: AgentSignInFailure | null) => {
    if (s.endedAt !== null) return;
    s.state = state;
    s.failure = failure;
    s.endedAt = now();
    if (s.timer !== null) clearTimeout(s.timer);
    s.timer = null;
    notify(s);
  };
  const prune = () => {
    for (const [id, s] of sessions) if (s.endedAt !== null && now() - s.endedAt > KEEP_ENDED_MS) sessions.delete(id);
  };

  const start: AgentSignInShape["start"] = (agent) =>
    Effect.gen(function* () {
      prune();
      // One sign-in per agent at a time: a new start replaces the last one still running.
      for (const s of sessions.values()) {
        if (s.agent === agent && s.endedAt === null) {
          end(s, "failed", "exited");
          s.proc?.kill();
        }
      }
      const s: Session = { id: randomUUID(), agent, state: "started", failure: null, output: "", proc: null, endedAt: null, timer: null, waiters: new Set() };
      sessions.set(s.id, s);
      const proc = yield* config.spawnLogin(agent).pipe(Effect.orElseSucceed(() => null));
      if (proc === null) {
        end(s, "failed", "cli-missing");
        return view(s);
      }
      s.proc = proc;
      proc.onData((chunk) => {
        if (s.endedAt !== null) return;
        s.output = (s.output + chunk).slice(-OUTPUT_MAX);
        if (s.state === "started" && readLoginOutput(agent, s.output).asksForCode) s.state = "waiting-for-code";
        notify(s);
      });
      proc.onExit((code) => {
        if (s.endedAt !== null) return;
        if (code !== 0) return end(s, "failed", "exited");
        const after = config.afterDone?.(agent) ?? Effect.void;
        Effect.runFork(after.pipe(Effect.ignore, Effect.ensuring(Effect.sync(() => end(s, "done", null)))));
      });
      s.timer = setTimeout(() => {
        end(s, "failed", "timed-out");
        proc.kill();
      }, timeoutMs);
      s.timer.unref?.();
      // Answer once the link is known (or the login already ended), at most a few seconds.
      yield* Effect.callback<void>((resume) => {
        const check = () => {
          if (s.endedAt !== null || readLoginOutput(agent, s.output).url !== null) resume(Effect.void);
          else s.waiters.add(check);
        };
        check();
      }).pipe(Effect.timeout(`${firstLinkWaitMs} millis`), Effect.ignore);
      return view(s);
    });

  const get: AgentSignInShape["get"] = (id) => Effect.sync(() => {
    const s = sessions.get(id);
    return s === undefined ? null : view(s);
  });

  const sendCode: AgentSignInShape["sendCode"] = (id, code) =>
    Effect.sync(() => {
      const s = sessions.get(id);
      if (s === undefined) return null;
      const clean = code.replace(/[\r\n]+/g, "").trim();
      if (s.endedAt === null && s.proc !== null && clean !== "") {
        s.proc.write(`${clean}\r`);
        s.state = "started";
        // The code is the login's input, never kept in what is read back.
        s.output += "\n";
      }
      return view(s);
    });

  return { start, get, sendCode };
};

/** `file` as found on `PATH` (or itself when a path); `null` when it is not there to run. */
export const findOnPath = (file: string, path: string | undefined): string | null => {
  const runnable = (p: string) => {
    try {
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (isAbsolute(file) || file.includes("/")) return runnable(file) ? file : null;
  for (const dir of (path ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, file);
    if (runnable(candidate)) return candidate;
  }
  return null;
};

/**
 * The real login: the default account's `login` command (the same file, args and env as Settings ›
 * Accounts' login terminal), Codex with `--device-auth` so it needs no browser on this machine.
 */
export const ptyLogin =
  (accounts: Pick<AccountServiceShape, "defaultFor" | "terminalCommand">): SpawnLogin =>
  (agent) =>
    Effect.gen(function* () {
      const account = yield* accounts.defaultFor(agent);
      const { command } = yield* accounts.terminalCommand(account.id, "login").pipe(Effect.orElseSucceed(() => ({ command: null })));
      if (command === null) return null;
      const file = findOnPath(command.file, command.env.PATH);
      if (file === null) return null;
      const args = agent === "codex" ? [...command.args, "--device-auth"] : [...command.args];
      return yield* Effect.try(() => {
        const pty = ptySpawn(file, args, { name: "xterm-256color", cols: 200, rows: 40, cwd: command.env.HOME ?? process.cwd(), env: { ...command.env, BROWSER: "true" } });
        const proc: LoginProcess = {
          onData: (cb) => void pty.onData(cb),
          onExit: (cb) => void pty.onExit(({ exitCode }) => cb(exitCode)),
          write: (data) => pty.write(data),
          kill: () => {
            try {
              pty.kill();
            } catch {
              // Already gone.
            }
          },
        };
        return proc;
      }).pipe(Effect.orElseSucceed(() => null));
    });

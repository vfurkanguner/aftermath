import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { RemoteSignInFailure, RemoteSignIn, SignInAgent } from "@aftermath/contracts";
import { Effect } from "effect";
import { spawn as ptySpawn } from "node-pty";
import type { AccountServiceShape } from "./account-service.js";
import { accountNamed } from "./named-account.js";

/*
 * AFT-645: the agent's own sign-in on this machine, started by the owner from another of their
 * machines (a server reached over SSH): no terminal. The agent's CLI runs its login here in a PTY
 * (as Settings › Accounts' login terminal does, with the default account's env): Claude Code's
 * `claude auth login`, Codex's `codex login --device-auth`, Antigravity's `agy login --no-browser`.
 * Its output is read for the link to open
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

/** Starts `agent`'s login on the account of that name (`accountNamed`; null: the default); `null` when its CLI cannot run here (not installed). */
export type SpawnLogin = (agent: SignInAgent, account: string | null) => Effect.Effect<LoginProcess | null>;

export interface AgentSignInShape {
  /** `account`: the name of the account to sign in (null: the agent's default one). */
  readonly start: (agent: SignInAgent, account?: string | null) => Effect.Effect<RemoteSignIn>;
  /** `null`: no such sign-in (it ended long ago, or never was). */
  readonly get: (id: string) => Effect.Effect<RemoteSignIn | null>;
  readonly sendCode: (id: string, code: string) => Effect.Effect<RemoteSignIn | null>;
}

/** A login nobody finishes is stopped after this. */
export const SIGN_IN_TIMEOUT_MS = 15 * 60_000;
/** `start` waits this long for the link before it answers (the dialog then reads it again). */
const FIRST_LINK_WAIT_MS = 8_000;
/** An ended sign-in is still told this long. */
const KEEP_ENDED_MS = 10 * 60_000;
const OUTPUT_MAX = 64 * 1024;
const DETAIL_MAX = 200;

// Terminal escapes are control characters.
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const URL_RE = /https:\/\/[^\s"'<>]+/;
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
  // `agy login --no-browser` always waits for the page's code: its link is enough, whatever its prompt says.
  const pastes = agent === "antigravity" || (agent === "claude" && PASTE_RE.test(text));
  return { url, deviceCode, asksForCode: url !== null && pastes };
};

/**
 * Whether a login asks for a code again, from what it printed after the last one was pasted: only
 * a prompt still open at the end of it counts. The paste's own echo, or the prompt drawn again with
 * the code in it, does not. Exported for tests.
 */
export const asksAgain = (agent: SignInAgent, sincePaste: string): boolean => {
  const last = lastLine(sincePaste);
  return last !== null && /[>:]$/.test(last) && (agent === "antigravity" || (agent === "claude" && PASTE_RE.test(last)));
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
  state: RemoteSignIn["state"];
  failure: RemoteSignInFailure | null;
  output: string;
  /** What it printed after the last pasted code; null: none pasted yet. */
  sincePaste: string | null;
  readonly ownConfig: boolean;
  proc: LoginProcess | null;
  endedAt: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  readonly waiters: Set<() => void>;
}

export interface AgentSignInConfig {
  readonly spawnLogin: SpawnLogin;
  /** After a login ends well: re-read the agent's account so a move's readiness check sees it. */
  readonly afterDone?: (agent: SignInAgent, account: string | null) => Effect.Effect<void>;
  /** Whether the account's login lives in a config folder of its own (`RemoteSignIn.ownConfig`). */
  readonly ownConfig?: (agent: SignInAgent, account: string | null) => Effect.Effect<boolean>;
  readonly timeoutMs?: number;
  readonly firstLinkWaitMs?: number;
  readonly now?: () => number;
}

export const makeAgentSignIn = (config: AgentSignInConfig): AgentSignInShape => {
  const sessions = new Map<string, Session>();
  const now = config.now ?? Date.now;
  const timeoutMs = config.timeoutMs ?? SIGN_IN_TIMEOUT_MS;
  const firstLinkWaitMs = config.firstLinkWaitMs ?? FIRST_LINK_WAIT_MS;

  const view = (s: Session): RemoteSignIn => {
    const read = readLoginOutput(s.agent, s.output);
    return {
      id: s.id,
      agent: s.agent,
      state: s.state,
      url: read.url,
      deviceCode: read.deviceCode,
      failure: s.failure,
      detail: s.state === "failed" && s.failure === "exited" ? lastLine(s.output) : null,
      ...(s.ownConfig ? { ownConfig: true } : {}),
    };
  };
  const notify = (s: Session) => {
    for (const w of s.waiters) w();
    s.waiters.clear();
  };
  const end = (s: Session, state: "done" | "failed", failure: RemoteSignInFailure | null) => {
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

  const start: AgentSignInShape["start"] = (agent, account = null) =>
    Effect.gen(function* () {
      const ownConfig = config.ownConfig === undefined ? false : yield* config.ownConfig(agent, account);
      prune();
      // One sign-in per agent at a time: a new start replaces the last one still running.
      for (const s of sessions.values()) {
        if (s.agent === agent && s.endedAt === null) {
          end(s, "failed", "exited");
          s.proc?.kill();
        }
      }
      const s: Session = { id: randomUUID(), agent, state: "started", failure: null, output: "", sincePaste: null, ownConfig, proc: null, endedAt: null, timer: null, waiters: new Set() };
      sessions.set(s.id, s);
      s.timer = setTimeout(() => {
        end(s, "failed", "timed-out");
        s.proc?.kill();
      }, timeoutMs);
      s.timer.unref?.();
      const attach = (proc: LoginProcess | null) => {
        if (proc === null) return end(s, "failed", "cli-missing");
        // Replaced or timed out while the CLI was being installed.
        if (s.endedAt !== null) return proc.kill();
        s.proc = proc;
        proc.onData((chunk) => {
          if (s.endedAt !== null) return;
          s.output = (s.output + chunk).slice(-OUTPUT_MAX);
          if (s.sincePaste !== null) s.sincePaste = (s.sincePaste + chunk).slice(-OUTPUT_MAX);
          const asks = s.sincePaste === null ? readLoginOutput(agent, s.output).asksForCode : asksAgain(agent, s.sincePaste);
          if (s.state === "started" && asks) s.state = "waiting-for-code";
          notify(s);
        });
        proc.onExit((code) => {
          if (s.endedAt !== null) return;
          if (code !== 0) return end(s, "failed", "exited");
          const after = config.afterDone?.(agent, account) ?? Effect.void;
          Effect.runFork(after.pipe(Effect.ignore, Effect.ensuring(Effect.sync(() => end(s, "done", null)))));
        });
      };
      // Not awaited: installing a missing CLI first takes longer than the asking machine waits.
      Effect.runFork(config.spawnLogin(agent, account).pipe(Effect.orElseSucceed(() => null), Effect.map(attach)));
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
        s.state = "started";
        s.sincePaste = "";
        s.proc.write(`${clean}\r`);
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

/** An install that hangs is stopped after this (the sign-in then says the CLI is missing). */
const INSTALL_TIMEOUT_MS = 5 * 60_000;

/** Runs a CLI's installer to its end, whatever that is: whether the CLI is there then says how it went. */
const runInstall = (install: { readonly file: string; readonly args: ReadonlyArray<string>; readonly env: NodeJS.ProcessEnv }): Effect.Effect<void> => {
  const home = install.env.HOME;
  // `npm i -g` writes to its prefix: the user's own, not the image's root-owned one.
  const env = home === undefined ? install.env : { ...install.env, NPM_CONFIG_PREFIX: join(home, ".local") };
  return Effect.callback<void>((resume) => {
    const child = spawn(install.file, [...install.args], { env, cwd: home, stdio: "ignore", timeout: INSTALL_TIMEOUT_MS });
    child.once("error", () => resume(Effect.void));
    child.once("exit", () => resume(Effect.void));
  });
};

/** Wide enough that no sign-in link is broken over two lines (Google's run past 200 characters). */
const LOGIN_COLS = 4_000;

/**
 * The real login: the account's `login` command (the same file, args and env as Settings ›
 * Accounts' login terminal), in the form that needs no browser on this machine: Codex with
 * `--device-auth`, Antigravity with its pasted code. `installMissing` (an Aftermath Cloud host, whose
 * image ships neither Codex nor Antigravity): a CLI that is not there is installed first, with the
 * vendor's own installer, into `~/.local`. On the owner's own machine nothing is installed unasked.
 */
export const ptyLogin =
  (accounts: Pick<AccountServiceShape, "defaultFor" | "list" | "terminalCommand">, installMissing = false): SpawnLogin =>
  (agent, name) =>
    Effect.gen(function* () {
      const account = yield* accountNamed(accounts, agent, name);
      const { command } = yield* accounts.terminalCommand(account.id, agent === "antigravity" ? "login-code" : "login").pipe(Effect.orElseSucceed(() => ({ command: null })));
      if (command === null) return null;
      const find = () => findOnPath(command.file, command.env.PATH);
      let file = find();
      if (file === null && installMissing) {
        const { command: install } = yield* accounts.terminalCommand(account.id, "install").pipe(Effect.orElseSucceed(() => ({ command: null })));
        if (install !== null) yield* runInstall(install);
        file = find();
      }
      if (file === null) return null;
      const args = agent === "codex" ? [...command.args, "--device-auth"] : [...command.args];
      return yield* Effect.try(() => {
        const pty = ptySpawn(file, args, { name: "xterm-256color", cols: LOGIN_COLS, rows: 40, cwd: command.env.HOME ?? process.cwd(), env: { ...command.env, BROWSER: "true" } });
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

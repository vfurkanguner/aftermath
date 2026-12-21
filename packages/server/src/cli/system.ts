import { spawnSync } from "node:child_process";
import { homedir } from "node:os";

/*
 * What the CLI's commands touch outside themselves: processes, output, the loopback server. One
 * seam, so each command's unit test runs it against a fake service manager and a fake server.
 */

export interface RunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Why it could not be run or finish (`ENOENT`: no such command; `ETIMEDOUT`: killed at the timeout). */
  readonly error?: string | undefined;
}

export interface RunOptions {
  /** Written to the child's stdin (how a value that must not be an argument is passed). */
  readonly input?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export interface System {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly uid: number | undefined;
  /** Runs a command and captures its output (no shell: arguments are never parsed). */
  readonly run: (file: string, args: ReadonlyArray<string>, options?: RunOptions) => RunResult;
  /** Runs a command on this terminal (its output is the user's), answering its exit code. */
  readonly runInteractive: (file: string, args: ReadonlyArray<string>) => number;
  readonly fetch: typeof fetch;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** Asks a yes/no question on the terminal; undefined when there is no terminal to ask on. */
  readonly confirm: (question: string) => Promise<boolean | undefined>;
}

const DEFAULT_TIMEOUT_MS = 60_000;

export const realSystem = (): System => ({
  platform: process.platform,
  env: process.env,
  home: homedir(),
  uid: typeof process.getuid === "function" ? process.getuid() : undefined,
  run: (file, args, options) => {
    const r = spawnSync(file, [...args], {
      encoding: "utf8",
      input: options?.input,
      timeout: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      env: options?.env ?? process.env,
      stdio: [options?.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    return {
      status: r.error === undefined ? r.status : null,
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
      ...(r.error === undefined ? {} : { error: (r.error as NodeJS.ErrnoException).code ?? r.error.message }),
    };
  },
  runInteractive: (file, args) => {
    const r = spawnSync(file, [...args], { stdio: "inherit" });
    return r.error === undefined ? (r.status ?? 1) : 127;
  },
  fetch: globalThis.fetch,
  out: (text) => void process.stdout.write(`${text}\n`),
  err: (text) => void process.stderr.write(`${text}\n`),
  confirm: async (question) => {
    if (!process.stdin.isTTY) return undefined;
    const { createInterface } = await import("node:readline/promises");
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
    } finally {
      rl.close();
    }
  },
});

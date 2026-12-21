import { join } from "node:path";
import { AFTERMATH_RUN_ID_ENV, SANDBOX_SKIP_MARKER, type SandboxPolicy, type SandboxSkips } from "@aftermath/contracts";
import { Effect } from "effect";
import { parseSandboxSkips } from "./harness-failures.js";
import type { SuiteSandbox } from "../sandbox/suite-sandbox.js";
import { KILL_GRACE_MS, newRunId, sandboxedChildEnv, spawnGroup, suiteSandboxFor, suiteTempEnv } from "./test-run.js";

/*
 * C3 §2 step 4: one merge check, run in the merge worktree. The merged tree's own code runs here
 * (install scripts, tests), so it runs like the board's Test column suite: under `sandbox-exec`
 * with the sandbox policy (`seatbeltProfile`) and the safe env (`sandboxedChildEnv`: the minimal
 * keys and the project's declared env, never the owner's credentials), in its own process group
 * (a timeout or an interrupt kills the whole tree). Never an agent turn.
 */

/** §2 step 4: each check gets at most this long. */
export const MERGE_CHECK_TIMEOUT_MS = 15 * 60_000;
/** §2 step 5: the failure note keeps this many of the output's last lines. */
export const CHECK_TAIL_LINES = 80;
const TAIL_BYTES = 64 * 1024;

export type CheckOutcome =
  /** `skips`: the tests the check skipped (`parseSandboxSkips`); absent when none. */
  | { readonly kind: "passed"; readonly skips?: SandboxSkips }
  | { readonly kind: "failed"; readonly exitCode: number | null; readonly tail: string; readonly timedOut: boolean };

/** The last `CHECK_TAIL_LINES` lines of `text` (a trailing newline dropped). */
export const tailLines = (text: string, lines: number = CHECK_TAIL_LINES): string =>
  text.replace(/\n+$/, "").split("\n").slice(-lines).join("\n");

/**
 * The writable caches a sandboxed check is pointed at (npm's cache and logs default to `~/.npm`,
 * which the sandbox does not allow): `<merge worktree>/node_modules/.cache/aftermath-merge-check`,
 * inside the check's writable dir and wiped with the merge worktree's `node_modules`.
 */
export const checkCacheEnv = (mergePath: string): Record<string, string> => {
  const dir = join(mergePath, "node_modules", ".cache", "aftermath-merge-check");
  return { npm_config_cache: join(dir, "npm"), npm_config_logs_dir: join(dir, "npm-logs"), npm_config_update_notifier: "false" };
};

/** The tools a merge check's tests must be able to run (`AFTERMATH_REQUIRE_TOOLS`, test-support/tools.ts). */
export const CHECK_REQUIRED_TOOLS_ENV: Readonly<Record<string, string>> = { AFTERMATH_REQUIRE_TOOLS: "git" };

export const runCheck = (spec: {
  readonly cwd: string;
  readonly command: string;
  /** Null only in tests: the check then runs unsandboxed (still with the safe env). */
  readonly sandbox: SandboxPolicy | null;
  /** Extra env (`checkCacheEnv`). */
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}): Effect.Effect<CheckOutcome> =>
  runGroup({
    cwd: spec.cwd,
    command: spec.command,
    // `AFTERMATH_SANDBOXED_CHECK`: tests that need what the sandbox withholds by design (setuid
    // `ps`, the `/usr/bin/git` shim with a scratch HOME) skip themselves; Review/Test run them.
    // `AFTERMATH_REQUIRE_TOOLS=git` (follow-ups E): git's tests run in a check and fail when its
    // sandbox stops git, never skip quietly (`test-support/tools.ts`).
    env: sandboxedChildEnv(spec.cwd, {
      CI: "1",
      // AFT-599: each check run's own id, so concurrent runs of one project keep their state apart.
      [AFTERMATH_RUN_ID_ENV]: newRunId(),
      ...CHECK_REQUIRED_TOOLS_ENV,
      ...(spec.sandbox === null ? {} : { AFTERMATH_SANDBOXED_CHECK: "1", ...suiteTempEnv(spec.sandbox) }),
      ...spec.env,
    }),
    ...(spec.sandbox === null ? {} : { sandbox: suiteSandboxFor(spec.sandbox) }),
    timeoutMs: spec.timeoutMs ?? MERGE_CHECK_TIMEOUT_MS,
  });

/** The sandbox-skip marker lines kept (whole, wherever they are in the output). */
const SKIP_LINES_MAX = 500;

/**
 * One harness command in its own process group (a timeout or an interrupt kills the whole tree):
 * passed on exit 0 (with the tests it skipped), else failed with the output's tail.
 */
export const runGroup = (spec: {
  readonly cwd: string;
  readonly command: string;
  readonly env: Record<string, string>;
  readonly sandbox?: SuiteSandbox;
  readonly timeoutMs: number;
}): Effect.Effect<CheckOutcome> =>
  Effect.callback<CheckOutcome>((resume, signal) => {
    const child = spawnGroup(spec.command, [], {
      cwd: spec.cwd,
      env: spec.env,
      ...(spec.sandbox === undefined ? {} : { sandbox: spec.sandbox }),
    });
    let tail = "";
    // Skip markers are printed early (when a test file is collected), so the tail may have lost
    // them: every marker line is kept on its own, per stream.
    const skipLines: string[] = [];
    const partial = { out: "", err: "" };
    const scan = (stream: "out" | "err", text: string, flush: boolean) => {
      const lines = (partial[stream] + text).split("\n");
      partial[stream] = flush ? "" : (lines.pop() ?? "");
      for (const line of lines) {
        if (skipLines.length < SKIP_LINES_MAX && line.includes(SANDBOX_SKIP_MARKER)) skipLines.push(line);
      }
    };
    const take = (stream: "out" | "err") => (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      tail = (tail + text).slice(-TAIL_BYTES);
      scan(stream, text, false);
    };
    child.stdout?.on("data", take("out"));
    child.stderr?.on("data", take("err"));
    let timedOut = false;
    let done = false;
    let killTimer: NodeJS.Timeout | undefined;
    const kill = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        // Already gone.
      }
    };
    const stop = () => {
      kill("SIGTERM");
      killTimer ??= setTimeout(() => kill("SIGKILL"), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, spec.timeoutMs);
    signal.addEventListener("abort", stop, { once: true });
    let closed: () => void = () => {};
    const exited = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      closed();
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      signal.removeEventListener("abort", stop);
      if (code === 0 && !timedOut) {
        scan("out", "", true);
        scan("err", "", true);
        const skips = parseSandboxSkips(skipLines.join("\n"));
        return resume(Effect.succeed(skips === null ? { kind: "passed" } : { kind: "passed", skips }));
      }
      resume(Effect.succeed({ kind: "failed", exitCode: code, tail: tailLines(tail), timedOut }));
    };
    child.on("error", (e) => {
      tail += `\n${e.message}`;
      finish(null);
    });
    child.on("close", (code) => finish(code));
    return Effect.promise(() => {
      if (!done) stop();
      return exited;
    });
  });

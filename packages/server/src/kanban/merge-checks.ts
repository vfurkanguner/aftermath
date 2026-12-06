import type { SandboxPolicy } from "@aftermath/contracts";
import { Effect } from "effect";
import { KILL_GRACE_MS, sandboxedChildEnv, seatbeltProfile, spawnGroup } from "./test-run.js";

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
  | { readonly kind: "passed" }
  | { readonly kind: "failed"; readonly exitCode: number | null; readonly tail: string; readonly timedOut: boolean };

/** The last `CHECK_TAIL_LINES` lines of `text` (a trailing newline dropped). */
export const tailLines = (text: string, lines: number = CHECK_TAIL_LINES): string =>
  text.replace(/\n+$/, "").split("\n").slice(-lines).join("\n");

export const runCheck = (spec: {
  readonly cwd: string;
  readonly command: string;
  /** Null only in tests: the check then runs unsandboxed (still with the safe env). */
  readonly sandbox: SandboxPolicy | null;
  readonly timeoutMs?: number;
}): Effect.Effect<CheckOutcome> =>
  Effect.callback<CheckOutcome>((resume, signal) => {
    const child = spawnGroup(spec.command, [], {
      cwd: spec.cwd,
      env: sandboxedChildEnv(spec.cwd, { CI: "1" }),
      ...(spec.sandbox === null ? {} : { sandboxProfile: seatbeltProfile(spec.sandbox) }),
    });
    let tail = "";
    const take = (chunk: Buffer) => {
      tail = (tail + chunk.toString("utf8")).slice(-TAIL_BYTES);
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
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
    }, spec.timeoutMs ?? MERGE_CHECK_TIMEOUT_MS);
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
      if (code === 0 && !timedOut) return resume(Effect.succeed({ kind: "passed" }));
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

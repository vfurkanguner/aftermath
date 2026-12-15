import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { APP_BUNDLE_ID, LEGACY_APP_BUNDLE_ID, selfUpdatePendingStatus } from "@aftermath/contracts";
import type { SelfUpdateLaunch } from "../config.js";
import { IDLE_MS, nextIdleSince, parseBadShas, shouldUpdate, tailLines } from "./decide.js";
import { swapScript } from "./swap-script.js";

/*
 * Self-update (owner decision 2026-12-06): when the app's own source repo (`selfUpdate.repoPath`)
 * has a checked-out HEAD other than the commit the running app was packaged from, and the board
 * has been idle (no live card run, no merge in flight) for 2 minutes, the app:
 *
 *   1. builds that commit in a dedicated detached worktree (`<repo>/.aftermath/self-update`,
 *      reused: `reset --hard <sha>`): `pnpm install --prefer-offline`, then scripts/package.mjs
 *      (`npm run package`). Electron's dist is copied from the owner's checkout when the worktree
 *      has none. Never builds in the owner's checkout. A failure: logged, a Todo card, and that
 *      sha is never built again.
 *   2. holds the dispatcher (no new starts), re-checks the board is still idle, writes the swap
 *      script (swap-script.ts) and starts it detached. The script quits the app, swaps the bundle,
 *      opens the new one and rolls back when it never reports healthy.
 *
 * The new app writes `<dataDir>/self-update/healthy` (its build sha) at boot. The dispatcher hold
 * is in memory, so it clears on boot; C1 §5's resume after restart requeues what the quit stopped.
 * Checks run every 5 minutes, after each merge-queue merge, and when the idle wait runs out.
 */

export const CHECK_INTERVAL_MS = 5 * 60_000;
const IDLE_SAMPLE_MS = 15_000;
/** The swap script quits the app well within this; a server still alive after it releases the hold. */
const SWAP_GIVE_UP_MS = 5 * 60_000;
const TAIL_LINES = 60;
/** A build step still running after this is killed (its process group) and fails the build. */
const STEP_TIMEOUT_MS = 30 * 60_000;
/** The quit goes to the app's id and the one it had before the release identity (the update that crosses the rename). */
const APP_IDS = [APP_BUNDLE_ID, LEGACY_APP_BUNDLE_ID];
export const WORKTREE_REL = ".aftermath/self-update";
const BUILT_APP_REL = "apps/desktop/release/mac-arm64/Aftermath.app";
const ELECTRON_REL = "apps/desktop/node_modules/electron";

export interface SelfUpdateDeps {
  readonly launch: SelfUpdateLaunch;
  readonly dataDir: string;
  /** The setting; null: off. */
  readonly repoPath: () => string | null;
  readonly liveRuns: () => number;
  readonly mergeInFlight: () => boolean;
  /** Holds (true) or releases (false) the board dispatcher. */
  readonly holdDispatch: (on: boolean) => Promise<void>;
  readonly status: (line: string) => Promise<void>;
  /** A Todo card "Fix: self-update build failed at <sha7>" in the repo's project. */
  readonly buildFailed: (repoPath: string, sha: string, tail: string) => Promise<void>;
  /** PATH for git, pnpm and node children (the login PATH). */
  readonly childPath: () => string;
  readonly log: (line: string) => void;
}

export interface SelfUpdater {
  /** A check now (after a merge, say). Never throws; coalesces with a running one. */
  readonly kick: () => void;
  readonly stop: () => void;
}

interface RunResult {
  readonly code: number | null;
  readonly output: string;
}

/** Never throws (a full disk or a removed state dir must not take the server down). */
const tryAppend = (file: string, text: string) => {
  try {
    appendFileSync(file, text);
  } catch {
    // The log is best effort.
  }
};

const run = (
  cmd: string,
  args: ReadonlyArray<string>,
  cwd: string,
  path: string,
  logFile?: string,
  timeoutMs = STEP_TIMEOUT_MS,
): Promise<RunResult> =>
  new Promise((resolve) => {
    let output = "";
    let settled = false;
    const done = (r: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, PATH: path, CI: "1", FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group, so a timeout kills the whole tree (pnpm, vp, electron-builder).
      detached: true,
    });
    const timer = setTimeout(() => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
      done({ code: -1, output: `${output}\n${cmd}: killed after ${timeoutMs / 60_000} min` });
    }, timeoutMs);
    timer.unref();
    const onData = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      output += text;
      // Only the tail is ever needed in memory; the whole goes to the log file.
      if (output.length > 200_000) output = output.slice(-100_000);
      if (logFile !== undefined) tryAppend(logFile, text);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (e) => done({ code: -1, output: `${output}\n${cmd}: ${e.message}` }));
    child.on("close", (code) => done({ code, output }));
  });

export const makeSelfUpdater = (deps: SelfUpdateDeps): SelfUpdater => {
  const stateDir = join(deps.dataDir, "self-update");
  const marker = join(stateDir, "healthy");
  const badFile = join(stateDir, "bad-shas");
  // This app booted: tell a swap script waiting on us that we are healthy. A failure only
  // costs a rollback (logged), never the boot.
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(marker, deps.launch.buildSha);
  } catch (e) {
    deps.log(`self-update: healthy marker not written: ${String(e)}`);
  }

  let idleSince: number | null = null;
  let busy = false;
  let again = false;
  let stopped = false;
  /** The sha whose bundle is built and waiting for an idle board. */
  let built: { sha: string; bundle: string } | null = null;
  let idleTimer: NodeJS.Timeout | undefined;
  let giveUpTimer: NodeJS.Timeout | undefined;
  /** A swap script was started: no further check until it restarts us or the give-up fires. */
  let swapping = false;

  const boardBusy = () => deps.liveRuns() > 0 || deps.mergeInFlight();
  const sample = () => {
    idleSince = nextIdleSince(idleSince, boardBusy(), Date.now());
  };
  const badShas = () => (existsSync(badFile) ? parseBadShas(readFileSync(badFile, "utf8")) : new Set<string>());
  const markBad = (sha: string) => tryAppend(badFile, `${sha}\n`);

  const build = async (repo: string, sha: string): Promise<string | null> => {
    const path = deps.childPath();
    const sha7 = sha.slice(0, 7);
    const wt = join(repo, WORKTREE_REL);
    const logFile = join(stateDir, `build-${sha7}.log`);
    tryAppend(logFile, `self-update build of ${sha} in ${wt}\n`);
    await deps.status(selfUpdatePendingStatus.building(sha));
    deps.log(`self-update: building ${sha7}`);
    const fail = async (what: string, out: string) => {
      const tail = tailLines(`${out}\n${what}`, TAIL_LINES);
      deps.log(`self-update: build of ${sha7} failed: ${what}`);
      markBad(sha);
      await deps.status(`Build of ${sha7} failed (not retried)`);
      await deps.buildFailed(repo, sha, tail);
      return null;
    };
    const step = async (cmd: string, args: ReadonlyArray<string>, cwd: string) => {
      tryAppend(logFile, `\n$ ${cmd} ${args.join(" ")}\n`);
      const r = await run(cmd, args, cwd, path, logFile);
      return r.code === 0 ? null : `${cmd} ${args.join(" ")} exited ${r.code}` + `\n${r.output}`;
    };
    // The worktree: made once (detached), then reused.
    if (!existsSync(join(wt, ".git"))) {
      await run("git", ["-C", repo, "worktree", "prune"], repo, path, logFile);
      const e = await step("git", ["-C", repo, "worktree", "add", "--detach", wt, sha], repo);
      if (e !== null) return fail("git worktree add failed", e);
    } else {
      const e = await step("git", ["-C", wt, "reset", "--hard", sha], wt);
      if (e !== null) return fail("git reset --hard failed", e);
    }
    {
      const e = await step("pnpm", ["install", "--prefer-offline"], wt);
      if (e !== null) return fail("pnpm install failed", e);
    }
    // Known packaging issue ("electronDist does not exist"): copy Electron's dist from the owner's checkout.
    try {
      const dst = join(realpathSync(join(wt, ELECTRON_REL)), "dist");
      if (!existsSync(dst)) {
        const src = join(realpathSync(join(repo, ELECTRON_REL)), "dist");
        const e = await step("ditto", [src, dst], wt);
        if (e !== null) return fail("copying Electron's dist failed", e);
      }
    } catch (e) {
      return fail(`Electron's dist not found: ${String(e)}`, "");
    }
    {
      const e = await step("node", ["scripts/package.mjs"], wt);
      if (e !== null) return fail("scripts/package.mjs failed", e);
    }
    const bundle = join(wt, BUILT_APP_REL);
    if (!existsSync(bundle)) return fail(`${BUILT_APP_REL} is missing after the package`, "");
    deps.log(`self-update: built ${sha7}`);
    return bundle;
  };

  const swap = async (sha: string, bundle: string) => {
    if (swapping || badShas().has(sha)) return;
    await deps.holdDispatch(true);
    // A start may have slipped in between the decision and the hold.
    if (boardBusy()) {
      await deps.holdDispatch(false);
      return;
    }
    const logFile = join(homedir(), "Library/Logs/aftermath-swap.log");
    const script = join(stateDir, "swap.sh");
    try {
      mkdirSync(join(homedir(), "Library/Logs"), { recursive: true });
      writeFileSync(
        script,
        swapScript({
          appBundle: deps.launch.appBundle,
          newBundle: bundle,
          appPid: deps.launch.appPid,
          appIds: APP_IDS,
          healthyMarker: marker,
          badShasFile: badFile,
          sha,
          logFile,
        }),
        { mode: 0o700 },
      );
      const child = spawn("/bin/bash", [script], { detached: true, stdio: "ignore", env: { ...process.env, PATH: deps.childPath() } });
      child.on("error", (e) => deps.log(`self-update: swap script failed to start: ${e.message}`));
      child.unref();
    } catch (e) {
      deps.log(`self-update: swap not started: ${String(e)}`);
      await deps.holdDispatch(false);
      return;
    }
    swapping = true;
    deps.log(`self-update: swapping to ${sha.slice(0, 7)}; the app restarts now`);
    await deps.status(selfUpdatePendingStatus.restarting(sha));
    // Still here long after: the swap never quit us. Release the board; never try this sha again.
    clearTimeout(giveUpTimer);
    giveUpTimer = setTimeout(() => {
      void deps.holdDispatch(false);
      swapping = false;
      built = null;
      markBad(sha);
      deps.log(`self-update: the swap to ${sha.slice(0, 7)} did not restart the app; sha marked bad`);
      void deps.status(`Restart into ${sha.slice(0, 7)} did not happen (not retried)`);
    }, SWAP_GIVE_UP_MS);
    giveUpTimer.unref();
  };

  const readHead = async (repo: string): Promise<string | null> => {
    const head = await run("git", ["-C", repo, "rev-parse", "HEAD"], repo, deps.childPath(), undefined, 60_000);
    return head.code === 0 ? head.output.trim() : null;
  };

  const check = async (): Promise<void> => {
    if (swapping) return;
    const repo = deps.repoPath();
    if (repo === null) {
      await deps.status("Off");
      return;
    }
    let headSha = await readHead(repo);
    if (headSha === null) {
      await deps.status(`Cannot read HEAD of ${repo}`);
      return;
    }
    sample();
    const decide = () =>
      shouldUpdate({
        headSha,
        buildSha: deps.launch.buildSha,
        liveRuns: deps.liveRuns(),
        mergeInFlight: deps.mergeInFlight(),
        idleSince,
        badShas: badShas(),
        nowMs: Date.now(),
      });
    let d = decide();
    switch (d.kind) {
      case "off":
        return;
      case "up-to-date":
        await deps.status("Up to date");
        return;
      case "bad-sha":
        await deps.status(`${d.sha.slice(0, 7)} failed before (not retried)`);
        return;
      case "busy":
        await deps.status(selfUpdatePendingStatus.waitsForIdle(d.sha));
        return;
      case "wait-idle":
        await deps.status(selfUpdatePendingStatus.waitsForIdle(d.sha));
        clearTimeout(idleTimer);
        idleTimer = setTimeout(kick, d.retryInMs + 1_000);
        idleTimer.unref();
        return;
      case "update":
        break;
    }
    const sha = d.sha;
    if (built === null || built.sha !== sha) {
      const bundle = await build(repo, sha);
      if (bundle === null) return;
      built = { sha, bundle };
    }
    if (stopped) return;
    // The build took minutes: HEAD may have moved (then the next check builds the new one), and
    // the board must still be idle (2 minutes) before the restart.
    const after = await readHead(repo);
    if (after !== sha) {
      again = true;
      return;
    }
    headSha = after;
    sample();
    d = decide();
    if (d.kind === "update" && d.sha === sha) {
      await swap(sha, built.bundle);
    } else {
      await deps.status(selfUpdatePendingStatus.builtWaitsForIdle(sha));
      if (d.kind === "wait-idle") {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(kick, d.retryInMs + 1_000);
        idleTimer.unref();
      }
    }
  };

  function kick(): void {
    if (stopped) return;
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    void (async () => {
      try {
        do {
          again = false;
          await check();
        } while (again && !stopped);
      } catch (e) {
        deps.log(`self-update: check failed: ${String(e)}`);
      } finally {
        busy = false;
      }
    })();
  }

  const sampler = setInterval(sample, IDLE_SAMPLE_MS);
  sampler.unref();
  const ticker = setInterval(kick, CHECK_INTERVAL_MS);
  ticker.unref();
  // A first look shortly after boot (the board settles, resumed runs start first).
  const first = setTimeout(kick, IDLE_MS / 4);
  first.unref();

  return {
    kick,
    stop: () => {
      stopped = true;
      clearInterval(sampler);
      clearInterval(ticker);
      clearTimeout(first);
      clearTimeout(idleTimer);
      clearTimeout(giveUpTimer);
    },
  };
};

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { APP_BUNDLE_ID, LEGACY_APP_BUNDLE_ID, type ReleaseUpdateView } from "@aftermath/contracts";
import type { AppLaunch } from "../config.js";
import { hostKind } from "../os-open.js";
import { installerOf, pickRelease, type ReleaseCandidate, RELEASES_URL } from "./releases.js";
import { swapScript } from "./swap-script.js";
import { DEVELOPER_ID_REQUIREMENT, type Run, type RunResult, verifyRelease } from "./verify.js";

/*
 * Release updates (owner decision 2026-12-15): the app's one update path. A packaged app checks the
 * public GitHub Releases shortly after boot and every 15 minutes (owner 2026-12-19; GitHub's unauthenticated
 * limit is 60 requests an hour per address). For a newer published release the updater:
 *
 *   1. downloads its zip and .sha256 by itself, in the background, into
 *      `<dataDir>/release-update/<version>/` and verifies them (verify.ts: the SHA-256, then
 *      Aftermath's Developer ID signature, team and bundle id, then the version). It is then ready
 *      (`available`, `downloaded`). A refusal is reported (`failed`) and nothing is installed; the
 *      owner's "Try again" downloads again. A download kept from an earlier launch is verified, not
 *      fetched, again.
 *   2. does nothing more without the owner's "Restart" (`install`). Then it waits until no card or chat turn runs and no merge is in flight, holds the dispatcher (no new
 *      start), checks once more, then starts the swap script (swap-script.ts) detached: it quits the
 *      app, swaps the bundle, opens the new one and rolls back when it never reports healthy.
 *
 * Every app writes `<dataDir>/release-update/healthy` (its version) at boot: the swap script waits
 * for it. A version that rolled back is listed in `bad-versions` and never offered again.
 */

export const CHECK_INTERVAL_MS = 15 * 60_000;
const FIRST_CHECK_MS = 8_000;
const RETRY_BACKOFF_MS = [60_000, 2 * 60_000, 5 * 60_000] as const;
const IDLE_POLL_MS = 15_000;
/** How often a running download reports its bytes. */
const PROGRESS_EVERY_MS = 500;
/** The swap script quits the app well within this; a server still alive after it releases the hold. */
const SWAP_GIVE_UP_MS = 5 * 60_000;
/** A release zip is ~200 MB; anything past this is not ours. */
const MAX_ZIP_BYTES = 1024 * 1024 * 1024;
const MAX_SHA_BYTES = 4096;
const APP_IDS = [APP_BUNDLE_ID, LEGACY_APP_BUNDLE_ID];

export interface ReleaseUpdateDeps {
  readonly launch: AppLaunch;
  readonly dataDir: string;
  /** The running app's version (`1.2.3`). */
  readonly version: string;
  readonly fetch: typeof globalThis.fetch;
  /** Runs a command (ditto, codesign, plutil); never throws. */
  readonly run: Run;
  readonly liveRuns: () => number;
  readonly mergeInFlight: () => boolean;
  /** Holds (true) or releases (false) the board dispatcher. */
  readonly holdDispatch: (on: boolean) => Promise<void>;
  readonly publish: (view: ReleaseUpdateView) => Promise<void>;
  /** Starts the swap script detached (tests replace it). */
  readonly startSwap: (script: string) => void;
  readonly log: (line: string) => void;
  readonly now?: () => number;
  /** How often a consented install looks for an idle board (default 15 s). */
  readonly idlePollMs?: number;
  /** Timers off (tests drive `check` and `install` themselves). */
  readonly manual?: boolean;
}

export interface ReleaseUpdater {
  /** A check now. Never throws; coalesces with a running one. */
  readonly check: () => Promise<void>;
  /** Downloads and verifies the update found, unless it is already here. Never throws. */
  readonly download: () => Promise<void>;
  /** The owner's "Restart" on a downloaded update, or "Try again" (a download) without one. Never throws. */
  readonly install: () => Promise<void>;
  readonly view: () => ReleaseUpdateView;
  readonly stop: () => void;
}

/** A version's own folder under the state folder. */
const VERSION_DIR = /^\d+\.\d+\.\d+$/;
const USER_AGENT = "Aftermath-Updater";

/** Never throws: an exit code and the combined output. */
export const runCommand: Run = (cmd, args) =>
  new Promise<RunResult>((resolve) => {
    let output = "";
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const onData = (chunk: Buffer) => {
      if (output.length < 100_000) output += chunk.toString("utf8");
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (e) => resolve({ code: -1, output: `${output}\n${cmd}: ${e.message}` }));
    child.on("close", (code) => resolve({ code, output }));
  });

export const makeReleaseUpdater = (deps: ReleaseUpdateDeps): ReleaseUpdater => {
  const now = deps.now ?? Date.now;
  const stateDir = join(deps.dataDir, "release-update");
  const marker = join(stateDir, "healthy");
  const badFile = join(stateDir, "bad-versions");
  // This app booted: tell a swap script waiting on us that we are healthy. A failure only costs
  // a rollback (logged), never the boot.
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(marker, deps.version);
  } catch (e) {
    deps.log(`release update: healthy marker not written: ${String(e)}`);
  }

  let view: ReleaseUpdateView = { state: "idle" };
  let candidate: ReleaseCandidate | null = null;
  /** The verified download, waiting for the owner's Restart. */
  let downloaded: { readonly version: string; readonly app: string; readonly dir: string } | null = null;
  let checking: Promise<void> | null = null;
  let installing = false;
  let stopped = false;
  let swapping = false;
  let etag: string | null = null;
  let consecutiveFailures = 0;
  let retryTimer: NodeJS.Timeout | undefined;
  let giveUpTimer: NodeJS.Timeout | undefined;
  const timers: NodeJS.Timeout[] = [];

  deps.log(`release update: watching v${deps.version}`);

  const set = async (next: ReleaseUpdateView) => {
    view = next;
    await deps.publish(next);
  };
  const badVersions = (): Set<string> => {
    try {
      return existsSync(badFile) ? new Set(readFileSync(badFile, "utf8").split("\n").map((l) => l.trim()).filter((l) => l !== "")) : new Set();
    } catch {
      return new Set();
    }
  };
  const boardBusy = () => deps.liveRuns() > 0 || deps.mergeInFlight();
  const baseHeaders = { "User-Agent": USER_AGENT, Accept: "application/vnd.github+json" };

  const scheduleRetry = () => {
    if (deps.manual === true || stopped) return;
    clearTimeout(retryTimer);
    const delay = RETRY_BACKOFF_MS[Math.min(consecutiveFailures - 1, RETRY_BACKOFF_MS.length - 1)] ?? RETRY_BACKOFF_MS[0];
    retryTimer = setTimeout(() => void check(), delay);
    retryTimer.unref();
  };

  const doCheck = async () => {
    // Mid-install the view belongs to the install.
    if (installing || swapping || stopped) return;
    let releases: unknown;
    let notModified = false;
    try {
      const reqHeaders: Record<string, string> = etag === null ? baseHeaders : { ...baseHeaders, "If-None-Match": etag };
      const res = await deps.fetch(RELEASES_URL, { headers: reqHeaders, signal: AbortSignal.timeout(30_000) });
      if (res.status === 304) {
        notModified = true;
      } else {
        if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
        const nextEtag = res.headers?.get?.("etag") ?? null;
        releases = await res.json();
        if (nextEtag !== null) etag = nextEtag;
      }
      consecutiveFailures = 0;
      clearTimeout(retryTimer);
      retryTimer = undefined;
    } catch (e) {
      // Offline, timeout, or rate limited: keep what the last check found and retry with backoff.
      consecutiveFailures += 1;
      deps.log(`release update: check failed: ${String(e)}`);
      scheduleRetry();
      return;
    }
    if (installing || swapping || stopped) return;
    const checkedAt = now();
    if (notModified) {
      if (candidate !== null && badVersions().has(candidate.version)) candidate = null;
    } else {
      const prevVersion = candidate?.version ?? null;
      candidate = pickRelease(releases, deps.version, badVersions(), deps.launch.selfUpdate ? undefined : installerOf(hostKind() === "wsl", process.arch));
      if (candidate !== null && candidate.version !== prevVersion) deps.log(`release update: v${candidate.version} available`);
    }
    if (candidate === null) return set({ state: "idle", checkedAt });
    if (!deps.launch.selfUpdate) return set({ state: "available", version: candidate.version, checkedAt, byHand: true });
    // A download that failed stays failed until the owner tries again (or a newer release comes).
    if (view.state === "failed" && view.version === candidate.version) return set({ ...view, checkedAt });
    await set({ state: "available", version: candidate.version, checkedAt, ...(downloaded?.version === candidate.version ? { downloaded: true } : {}) });
  };

  const check = (): Promise<void> => {
    checking ??= doCheck()
      .catch((e: unknown) => deps.log(`release update: check failed: ${String(e)}`))
      .finally(() => {
        checking = null;
        if (deps.manual !== true && view.state === "available") void download();
      });
    return checking;
  };

  /** Downloads `url` into `file`, returning its SHA-256 (hex); throws past `max` bytes. */
  const fetchFile = async (url: string, file: string, max: number, onBytes?: (received: number, total: number | null) => void): Promise<string> => {
    const res = await deps.fetch(url, { headers: { "User-Agent": USER_AGENT }, redirect: "follow", signal: AbortSignal.timeout(30 * 60_000) });
    if (!res.ok || res.body === null) throw new Error(`${url} answered ${res.status}`);
    const hash = createHash("sha256");
    const length = Number(res.headers.get("content-length"));
    const total = Number.isSafeInteger(length) && length > 0 && length <= max ? length : null;
    let bytes = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _enc, done) {
        bytes += chunk.length;
        if (bytes > max) {
          done(new Error(`${url} is larger than ${max} bytes`));
          return;
        }
        hash.update(chunk);
        onBytes?.(bytes, total);
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), meter, createWriteStream(file));
    return hash.digest("hex");
  };

  /** Leaves only `keep`'s folder: an update that was downloaded and never installed is replaced by the next. */
  const dropOtherDownloads = (keep: string): void => {
    for (const name of readdirSync(stateDir)) if (VERSION_DIR.test(name) && name !== keep) rmSync(join(stateDir, name), { recursive: true, force: true });
  };

  /** Downloads and verifies `c`; false when refused (the view says why). */
  const fetchVerified = async (c: ReleaseCandidate): Promise<boolean> => {
    const dir = join(stateDir, c.version);
    const zipPath = join(dir, c.zipName);
    const shaPath = `${zipPath}.sha256`;
    const extractDir = join(dir, "app");
    const checkedAt = view.checkedAt ?? now();
    const fail = async (cause: "download" | "verify", message: string) => {
      deps.log(`release update: ${c.version} refused: ${message}`);
      rmSync(dir, { recursive: true, force: true });
      await set({ state: "failed", version: c.version, checkedAt, cause, message });
      return false;
    };
    const verify = (zipDigest: string) =>
      verifyRelease({ zipPath, zipName: c.zipName, zipDigest, sha256Text: readFileSync(shaPath, "utf8"), version: c.version, extractDir, run: deps.run });
    const ready = async (app: string) => {
      downloaded = { version: c.version, app, dir };
      await set({ state: "available", version: c.version, checkedAt, downloaded: true });
      return true;
    };
    const emptyExtractDir = () => {
      rmSync(extractDir, { recursive: true, force: true });
      mkdirSync(extractDir, { recursive: true });
    };
    try {
      dropOtherDownloads(c.version);
      if (existsSync(zipPath) && existsSync(shaPath)) {
        emptyExtractDir();
        const hash = createHash("sha256");
        await pipeline(createReadStream(zipPath), hash);
        const kept = await verify(hash.digest("hex"));
        if (kept.ok) return ready(kept.app);
      }
      rmSync(dir, { recursive: true, force: true });
      emptyExtractDir();
      await set({ state: "downloading", version: c.version, checkedAt });
      await fetchFile(c.sha256Url, shaPath, MAX_SHA_BYTES);
      let toldAt = 0;
      const zipDigest = await fetchFile(c.zipUrl, zipPath, MAX_ZIP_BYTES, (received, total) => {
        const at = Date.now();
        if (total === null || at - toldAt < PROGRESS_EVERY_MS) return;
        toldAt = at;
        void set({ state: "downloading", version: c.version, checkedAt, received, total });
      });
      const result = await verify(zipDigest);
      return result.ok ? ready(result.app) : fail("verify", result.reason);
    } catch (e) {
      return fail("download", `the download failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const download = async (): Promise<void> => {
    if (installing || swapping || stopped) return;
    if (checking !== null) await checking;
    const c = candidate;
    if (c === null || !deps.launch.selfUpdate || downloaded?.version === c.version) return;
    installing = true;
    try {
      await fetchVerified(c);
    } catch (e) {
      deps.log(`release update: download failed: ${String(e)}`);
    } finally {
      installing = false;
    }
  };

  const swap = async (c: ReleaseCandidate, app: string, dir: string): Promise<boolean> => {
    await deps.holdDispatch(true);
    // A start may have slipped in between the decision and the hold.
    if (boardBusy()) {
      await deps.holdDispatch(false);
      return false;
    }
    try {
      const logDir = join(homedir(), "Library/Logs");
      mkdirSync(logDir, { recursive: true });
      const script = join(stateDir, "swap.sh");
      writeFileSync(
        script,
        swapScript({
          appBundle: deps.launch.appBundle,
          newBundle: app,
          downloadDir: dir,
          appPid: deps.launch.appPid,
          appIds: APP_IDS,
          healthyMarker: marker,
          badVersionsFile: badFile,
          version: c.version,
          logFile: join(logDir, "aftermath-update.log"),
          codesignRequirement: DEVELOPER_ID_REQUIREMENT,
        }),
        { mode: 0o700 },
      );
      deps.startSwap(script);
    } catch (e) {
      deps.log(`release update: swap not started: ${String(e)}`);
      await deps.holdDispatch(false);
      await set({ state: "failed", version: c.version, checkedAt: view.checkedAt ?? now(), cause: "install", message: "the install could not start" });
      return true;
    }
    swapping = true;
    deps.log(`release update: installing ${c.version}; the app restarts now`);
    await set({ state: "installing", version: c.version, ...(view.checkedAt === undefined ? {} : { checkedAt: view.checkedAt }) });
    // Still here long after: the swap never quit us. Release the board and say so.
    clearTimeout(giveUpTimer);
    giveUpTimer = setTimeout(() => {
      swapping = false;
      void deps.holdDispatch(false);
      deps.log(`release update: the install of ${c.version} did not restart the app`);
      void set({ state: "failed", version: c.version, checkedAt: view.checkedAt ?? now(), cause: "install", message: "the app did not restart" });
    }, SWAP_GIVE_UP_MS);
    if (deps.manual !== true) giveUpTimer.unref();
    return true;
  };

  const install = async (): Promise<void> => {
    if (installing || swapping || stopped) return;
    if (checking !== null) await checking;
    const c = candidate;
    if (c === null || (view.state !== "available" && view.state !== "failed")) return;
    const got = downloaded;
    // Nothing here to install yet (the download failed): get it, and let the owner choose when to restart.
    if (got === null || got.version !== c.version || !existsSync(got.app)) {
      downloaded = null;
      return download();
    }
    installing = true;
    try {
      const checkedAt = view.checkedAt;
      const keep = checkedAt === undefined ? {} : { checkedAt };
      // Never mid-run: wait for an idle board (the owner already said yes).
      let waiting = false;
      while (!stopped) {
        if (!boardBusy() && (await swap(c, got.app, got.dir))) return;
        if (!waiting) await set({ state: "waiting", version: c.version, ...keep });
        waiting = true;
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, deps.idlePollMs ?? IDLE_POLL_MS);
          if (deps.manual !== true) t.unref();
          timers.push(t);
        });
      }
    } catch (e) {
      deps.log(`release update: install failed: ${String(e)}`);
    } finally {
      installing = false;
    }
  };

  if (deps.manual !== true) {
    const first = setTimeout(() => void check(), FIRST_CHECK_MS);
    first.unref();
    const ticker = setInterval(() => void check(), CHECK_INTERVAL_MS);
    ticker.unref();
    timers.push(first, ticker);
  }

  return {
    check,
    download,
    install: () => install().catch((e: unknown) => deps.log(`release update: install failed: ${String(e)}`)),
    view: () => view,
    stop: () => {
      stopped = true;
      for (const t of timers) clearTimeout(t);
      clearTimeout(retryTimer);
      clearTimeout(giveUpTimer);
    },
  };
};

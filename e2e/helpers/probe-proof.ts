import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron } from "@playwright/test";
import { isolatedHomeEnv } from "./launch";
import {
  ASAR_REL,
  PROBE_APP,
  PROBE_BINARY,
  PACKAGED_DATA_SUBPATH,
  PACKAGED_ELECTRON_PROFILE_DIR,
  PROBE_HIDING_PROOF,
  probeHidingProof,
  sha256File,
  stockElectron,
  type HidingProof,
} from "./target";

/*
 * The hiding proof (owner ruling, Task 6). The packaged target refuses to launch until this has
 * passed for the current probe asar. Two stages, so no window can appear even if hiding fails:
 *
 * 1. Guarded: a stock-Electron lock holder (`lock-holder/`) holds the probe's single-instance lock
 *    on a temp HOME, so the probe quits at `requestSingleInstanceLock()` before any window. The
 *    probe's bootstrap must have installed the hider AND redirected the main's ESM `electron`
 *    import to the hiding subclass (the hider's own status report says so), and the holder must
 *    have seen the refused launch (so the real main ran with that binding).
 * 1b. No holder, the report env set: the hider SIGKILLs the process when the main constructs its first
 *    window, before `super()`, so no native window can exist; it must report that it got there.
 * 2. Only then, a real launch: from the main process, the window exists, `isVisible()` is false and
 *    the requested options were recorded; the WindowServer lists no on-screen window of the pid;
 *    no Dock tile (`app.dock.isVisible()` false, LaunchServices type not `Foreground`); and the
 *    frontmost app is the one that was frontmost before the launch. Checked at once and after a settle.
 * Every stage also requires the hider's `Notification` to be the recording no-op (phase 9, A2): the
 * packaged app posts real notifications while its window is hidden, so none may reach Notification Center.
 */

const here = dirname(fileURLToPath(import.meta.url));
const LOCK_HOLDER_APP = join(here, "lock-holder");
const HIDER_REPORT_ENV = "PROBE_HIDER_REPORT";
const HOLD_TIMEOUT_MS = 20_000;
const PROBE_EXIT_TIMEOUT_MS = 20_000;
const WINDOW_TIMEOUT_MS = 20_000;
const SETTLE_MS = 1_500;
const POLL_MS = 50;
const HOLDING = "HOLDING";
const SECOND_INSTANCE = "SECOND-INSTANCE";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check: () => boolean, ms: number, what: string): Promise<void> {
  const t0 = Date.now();
  while (!check()) {
    if (Date.now() - t0 > ms) throw new Error(`hiding proof: timed out waiting for ${what}`);
    await sleep(POLL_MS);
  }
}

const exited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

async function stop(child: ChildProcess): Promise<void> {
  if (exited(child)) return;
  child.kill("SIGTERM");
  const t0 = Date.now();
  while (!exited(child) && Date.now() - t0 < PROBE_EXIT_TIMEOUT_MS) await sleep(POLL_MS);
  if (!exited(child)) child.kill("SIGKILL");
}

/** The JXA / LaunchServices checks (imported lazily: packaged.ts imports launch.ts, which imports target.ts). */
async function onScreen(pid: number): Promise<{ windows: number; onscreen: number }> {
  const { onScreenWindowsOf } = await import("./packaged");
  return onScreenWindowsOf(pid);
}
async function appType(pid: number): Promise<string> {
  const { registeredApplicationType } = await import("./packaged");
  return registeredApplicationType(pid);
}
const HIDDEN_TYPES = ["UIElement", "BackgroundOnly"];
async function lsSampler(): Promise<{ stop: () => Promise<{ at: number; front: number | null; probeTypes: string[] }[]> }> {
  const { sampleLaunchServices } = await import("./packaged");
  return sampleLaunchServices(PROBE_BINARY);
}
/** Throws unless every sample kept the frontmost app and showed no Dock (Foreground) probe process. */
function judgeSamples(stage: string, frontBefore: number | null, samples: { front: number | null; probeTypes: string[] }[], probePid: number | null): void {
  if (samples.length < 2) throw new Error(`hiding proof: ${stage}: too few LaunchServices samples (${samples.length})`);
  const bad = samples.filter(
    (s) => s.probeTypes.some((t) => t === "Foreground") || s.front !== frontBefore || (probePid !== null && s.front === probePid),
  );
  if (bad.length > 0) {
    throw new Error(`hiding proof: ${stage}: Dock tile or activation seen in ${bad.length}/${samples.length} samples (${JSON.stringify(bad.slice(0, 3))})`);
  }
  lsEvidence[stage] = { samples: samples.length, dockOrActivation: 0 };
}
const lsEvidence: Record<string, { samples: number; dockOrActivation: number }> = {};
async function frontmost(): Promise<number | null> {
  const { frontmostPid } = await import("./packaged");
  return frontmostPid();
}

export type HiderReport = {
  installed: boolean;
  redirected: number;
  windows: number;
  exitedBeforeWindow?: boolean;
  /** Phase 9 (A2): the shim's `Notification` is the recording no-op, so nothing reaches Notification Center. */
  notificationShimmed?: boolean;
  /** B-I1: every `dialog.*`, `shell.openExternal` and `app.focus` is the recording no-op, and the crash handler is in. */
  osBlocked?: boolean;
};

/**
 * Stage 1b: the probe with no lock holder and the report env set. The hider exits the process the
 * moment the main constructs its first window, before `super()`, so no native window can exist;
 * the report shows the main reached the hiding subclass.
 */
export async function exitBeforeWindowCheck(home: string, scratch: string): Promise<{ report: HiderReport; signal: string | null }> {
  const reportFile = join(scratch, "hider-report-exit.json");
  const probe = spawn(PROBE_BINARY, [], {
    env: { ...(process.env as Record<string, string>), ...isolatedHomeEnv(home), [HIDER_REPORT_ENV]: reportFile },
    stdio: ["ignore", "ignore", "ignore"],
  });
  try {
    await waitFor(() => exited(probe), PROBE_EXIT_TIMEOUT_MS, "the probe to exit before its first window");
  } finally {
    await stop(probe);
  }
  const report = existsSync(reportFile)
    ? (JSON.parse(readFileSync(reportFile, "utf8")) as HiderReport)
    : { installed: false, redirected: 0, windows: 0 };
  return { report, signal: probe.signalCode };
}

/** Stage 1: the probe under the lock holder; resolves with the hider's report. Never shows a window. */
export async function guardedHiderCheck(home: string, scratch: string): Promise<{ report: HiderReport; refused: boolean }> {
  const reportFile = join(scratch, "hider-report.json");
  let holderOut = "";
  const lockDir = join(home, PACKAGED_DATA_SUBPATH, PACKAGED_ELECTRON_PROFILE_DIR);
  const holder = spawn(stockElectron(), [LOCK_HOLDER_APP, lockDir], {
    env: { PATH: process.env.PATH ?? "", ...isolatedHomeEnv(home), TMPDIR: process.env.TMPDIR ?? tmpdir() },
    stdio: ["ignore", "pipe", "pipe"],
  });
  holder.stdout!.on("data", (c: Buffer) => (holderOut += c.toString("utf8")));
  try {
    await waitFor(() => holderOut.includes(HOLDING) || exited(holder), HOLD_TIMEOUT_MS, "the lock holder");
    if (!holderOut.includes(HOLDING)) throw new Error("hiding proof: the lock holder did not get the lock");
    const probe = spawn(PROBE_BINARY, [], {
      env: { ...(process.env as Record<string, string>), ...isolatedHomeEnv(home), [HIDER_REPORT_ENV]: reportFile },
      stdio: ["ignore", "ignore", "ignore"],
    });
    try {
      await waitFor(() => exited(probe), PROBE_EXIT_TIMEOUT_MS, "the guarded probe to quit at the lock");
    } finally {
      await stop(probe);
    }
    await waitFor(() => holderOut.includes(SECOND_INSTANCE), HOLD_TIMEOUT_MS, "the holder to see the refused launch").catch(
      () => undefined,
    );
    const report = existsSync(reportFile)
      ? (JSON.parse(readFileSync(reportFile, "utf8")) as HiderReport)
      : { installed: false, redirected: 0, windows: 0 };
    return { report, refused: holderOut.includes(SECOND_INSTANCE) };
  } finally {
    await stop(holder);
  }
}

/** Runs both stages for the current probe and writes the proof; throws (and writes nothing) on any failure. */
export async function proveProbeHiding(): Promise<HidingProof> {
  const existing = probeHidingProof();
  if (existing !== undefined) return existing;
  rmSync(PROBE_HIDING_PROOF, { force: true });
  const probeAsarSha256 = sha256File(join(PROBE_APP, ASAR_REL));
  const scratch = mkdtempSync(join(tmpdir(), "aftermath-hiding-proof-"));
  try {
    const guardedHome = join(scratch, "guarded-home");
    mkdirSync(guardedHome, { recursive: true });
    const guarded = await guardedHiderCheck(guardedHome, scratch);
    if (
      !guarded.report.installed ||
      guarded.report.redirected < 1 ||
      guarded.report.windows !== 0 ||
      guarded.report.notificationShimmed !== true ||
      guarded.report.osBlocked !== true ||
      !guarded.refused
    ) {
      throw new Error(`hiding proof: the guarded stage failed (${JSON.stringify(guarded)}); no unguarded launch made`);
    }
    const exitHome = join(scratch, "exit-home");
    mkdirSync(exitHome, { recursive: true });
    const frontBefore1b = await frontmost();
    const sampler1b = await lsSampler();
    let beforeWindow: Awaited<ReturnType<typeof exitBeforeWindowCheck>>;
    let samples1b: { front: number | null; probeTypes: string[] }[];
    try {
      beforeWindow = await exitBeforeWindowCheck(exitHome, scratch);
    } finally {
      samples1b = await sampler1b.stop();
    }
    const b = beforeWindow.report;
    if (
      !b.installed ||
      b.redirected < 1 ||
      b.windows !== 1 ||
      b.exitedBeforeWindow !== true ||
      b.notificationShimmed !== true ||
      b.osBlocked !== true ||
      beforeWindow.signal !== "SIGKILL"
    ) {
      throw new Error(`hiding proof: the exit-before-window stage failed (${JSON.stringify(beforeWindow)}); no real launch made`);
    }
    judgeSamples("the exit-before-window stage", frontBefore1b, samples1b, null);

    const home = join(scratch, "home");
    mkdirSync(home, { recursive: true });
    const frontBefore = await frontmost();
    if (frontBefore === null) throw new Error("hiding proof: no frontmost app to compare against");
    // From before the spawn until after the settle, about every 50 ms: a Dock tile or an
    // activation at any moment (even before any app JavaScript ran) fails the proof.
    const sampler = await lsSampler();
    const app = await _electron.launch({
      executablePath: PROBE_BINARY,
      args: [],
      env: { ...(process.env as Record<string, string>), ...isolatedHomeEnv(home) },
      timeout: WINDOW_TIMEOUT_MS,
    }).catch(async (error: unknown) => {
      await sampler.stop();
      throw error;
    });
    try {
      await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
      const pid = app.process().pid!;
      const read = () =>
        app.evaluate(({ app: electronApp, BrowserWindow }) => {
          const w = BrowserWindow.getAllWindows()[0];
          const requested = (globalThis as unknown as { __aftermathRequested?: unknown[] }).__aftermathRequested;
          return {
            exists: w !== undefined,
            visible: w?.isVisible() ?? true,
            dockVisible: electronApp.dock?.isVisible() ?? false,
            requested: Array.isArray(requested) ? requested.length : 0,
          };
        });
      const sample = async () => ({ ...(await read()), ...(await onScreen(pid)), applicationType: await appType(pid), front: await frontmost() });
      const first = await sample();
      await sleep(SETTLE_MS);
      const settled = await sample();
      // Phase 9 (A2): the app's ESM `Notification` binding is the recording no-op (the redirect above
      // proves the binding goes through the shim; this proves what the shim exports and that it records).
      const notification = await app.evaluate(({ Notification: RealNotification }) => {
        const g = globalThis as unknown as {
          __aftermathHideWindowElectron?: { Notification?: unknown };
          __aftermathProbeNotifications?: { constructed: number; shown: unknown[] };
        };
        const Shimmed = g.__aftermathHideWindowElectron?.Notification as
          | (new (options: object) => { show(): void; close(): void })
          | undefined;
        const log = g.__aftermathProbeNotifications;
        if (Shimmed === undefined || log === undefined || Shimmed === (RealNotification as unknown)) {
          return { shimmed: false, recorded: false, shownByAppAtStart: -1 };
        }
        const shownByAppAtStart = log.shown.length;
        new Shimmed({ title: "hiding proof", body: "recorded, never shown", silent: true }).show();
        return { shimmed: true, recorded: log.shown.length === shownByAppAtStart + 1, shownByAppAtStart };
      });
      if (!notification.shimmed || !notification.recorded) {
        throw new Error(`hiding proof: Notification is not the recording no-op (${JSON.stringify(notification)})`);
      }
      // B-I1: the native alert and the OS hand-offs are the recording no-ops in the real launch, and
      // calling one records it and puts nothing on screen.
      const os = await app.evaluate(({ app: electronApp, dialog, shell }) => {
        const mark = (fn: unknown) => (fn as { __aftermathNoop?: boolean }).__aftermathNoop === true;
        const log = (globalThis as unknown as { __aftermathBlocked?: { api: string }[] }).__aftermathBlocked;
        const before = log?.length ?? -1;
        dialog.showErrorBox("hiding proof", "recorded, never shown");
        return {
          marked: mark(dialog.showErrorBox) && mark(dialog.showOpenDialog) && mark(dialog.showMessageBox) && mark(shell.openExternal) && mark(electronApp.focus),
          recorded: log !== undefined && log.length === before + 1 && log.at(-1)?.api === "dialog.showErrorBox",
          crashHandler: process.listenerCount("uncaughtException") > 0 && process.listenerCount("unhandledRejection") > 0,
        };
      });
      const afterAlert = await onScreen(pid);
      if (!os.marked || !os.recorded || !os.crashHandler || afterAlert.onscreen !== 0) {
        throw new Error(`hiding proof: dialogs/shell/crash handler are not blocked (${JSON.stringify({ os, afterAlert })})`);
      }
      const ok = [first, settled].every(
        (s) =>
          s.exists &&
          !s.visible &&
          s.requested > 0 &&
          s.onscreen === 0 &&
          !s.dockVisible &&
          HIDDEN_TYPES.includes(s.applicationType) &&
          s.front === frontBefore &&
          s.front !== pid,
      );
      const samples = await sampler.stop();
      if (!ok) throw new Error(`hiding proof: the launch was not hidden (${JSON.stringify({ frontBefore, first, settled })})`);
      judgeSamples("the real launch", frontBefore, samples, pid);
      const proof: HidingProof = {
        probeAsarSha256,
        provenAt: new Date().toISOString(),
        visible: settled.visible,
        onscreen: Math.max(first.onscreen, settled.onscreen),
        requested: settled.requested,
      };
      writeFileSync(
        PROBE_HIDING_PROOF,
        JSON.stringify(
          {
            ...proof,
            guarded,
            beforeWindow,
            dock: { visible: settled.dockVisible, applicationType: settled.applicationType },
            frontmostUnchanged: true, launchServicesSampling: lsEvidence,
            notification,
            os,
          },
          null,
          2,
        ) + "\n",
      );
      return proof;
    } finally {
      await sampler.stop();
      await app.close().catch(() => undefined);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

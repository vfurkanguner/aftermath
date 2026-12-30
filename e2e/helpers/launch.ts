import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, type ElectronApplication, type Page } from "@playwright/test";
import { appEntry, PACKAGED_DATA_SUBPATH, stockElectron, target, type Target } from "./target";

export { appEntry } from "./target";

/** Absolute path of the stock Electron binary installed for apps/desktop (the payload and dev hosts). */
export const electronBinary = stockElectron;

/** Every launched app keeps its window hidden and unfocused: runs never take over the screen. */
export const E2E_HIDDEN_ENV = { AFTERMATH_E2E_HIDDEN: "1" } as const;

/**
 * How long a test's cleanup waits for the app to quit before killing it. Under a loaded
 * whole-suite run (load average 60-110, 2026-12-09) a quit (the server stopping its suites and
 * agents first) took long enough that tests which had passed failed in their `afterEach`, and
 * workers in their 30 s teardown. How the app quits is tested where it is the subject
 * (phase-1 `server-gone-after-quit`); a test's cleanup only has to free the machine.
 */
const CLEANUP_CLOSE_MS = 20_000;
/** How long a packaged launch watches for onboarding (or its offer) to skip it. */
const PACKAGED_ONBOARDING_MS = 60_000;

/** Closes `app`, or kills its process when the quit takes longer than `ms`. Never throws. */
export async function closeWithin(app: ElectronApplication, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closed = app.close().then(
    () => true,
    () => true,
  );
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const done = await Promise.race([closed, late]);
  clearTimeout(timer);
  if (done) return;
  try {
    app.process().kill("SIGKILL");
  } catch {
    // Already gone.
  }
  // The killed process ends Playwright's own close; it no longer waits on the quit.
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 5_000))]);
}

export type Launched = {
  app: ElectronApplication;
  page: Page;
  /**
   * Not-yet-existing subdir of a temp dir; the app must create it. For the `packaged` target it is
   * `<HOME>/Library/Application Support/Aftermath` of the temp `HOME`.
   */
  dataDir: string;
  /**
   * What the main process (and the server it inherits stdio to) wrote since `_electron.launch`
   * resolved: Playwright reads the pipes from the spawn, so earlier lines (the server's boot) are
   * not here. Use `serverLog` for those.
   */
  output: () => string;
  /**
   * The server's own log so far (`<HOME>/Library/Logs/Aftermath/server.log` of this launch's
   * scratch home, macOS only), every line from its first, boot included; "" when none.
   */
  serverLog: () => string;
  /** `serverLog` from this launch on: a relaunch on the same home leaves the earlier run's lines out. */
  bootLog: () => string;
  /** Closes the app and removes the temp dir. */
  cleanup: () => Promise<void>;
  /** `Date.now()` taken just before `_electron.launch`. */
  launchedAt: number;
};

export type LaunchHooks = {
  /** Called with every stdout/stderr chunk of the main process and its `Date.now()` arrival time. */
  onChunk?: (chunk: string, at: number) => void;
};

const trackedRoots = new Set<string>();

const readFileOr = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

export const makeTempRoot = (): { root: string; dataDir: string } => {
  const root = mkdtempSync(join(tmpdir(), "aftermath-e2e-"));
  trackedRoots.add(root);
  return { root, dataDir: join(root, "data") };
};

/** A temp root whose `home/` is the `HOME` of a packaged launch; `dataDir` is where the app puts its data. */
export const makeTempHome = (): { root: string; home: string; dataDir: string } => {
  const root = mkdtempSync(join(tmpdir(), "aftermath-e2e-"));
  trackedRoots.add(root);
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  return { root, home, dataDir: join(home, PACKAGED_DATA_SUBPATH) };
};

/** The `HOME` a packaged `dataDir` belongs to. */
const homeOfDataDir = (dataDir: string): string => {
  const suffix = `/${PACKAGED_DATA_SUBPATH}`;
  if (!dataDir.endsWith(suffix)) throw new Error(`a packaged dataDir must end in ${suffix}: ${dataDir}`);
  return dataDir.slice(0, -suffix.length);
};

/** A scratch home's git config file (phase 9's `seedHome` copies phase 6's scratch gitconfig there). */
export const HOME_GITCONFIG = ".gitconfig";
const HOME_XDG = ".config";
const XDG_DIRS: Readonly<Record<string, string>> = {
  XDG_DATA_HOME: ".local/share",
  XDG_CACHE_HOME: ".cache",
  XDG_STATE_HOME: ".local/state",
  XDG_RUNTIME_DIR: ".xdg/runtime",
  XDG_CONFIG_DIRS: ".xdg/config-dirs",
  XDG_DATA_DIRS: ".xdg/data-dirs",
};

/** Shell startup-file variables of a scratch launch: zsh's dir is the home, bash's and sh's files are none. */
const SHELL_STARTUP_ENV = (home: string): Record<string, string> => ({ ZDOTDIR: home, BASH_ENV: "", ENV: "" });

/**
 * Phase 9 (pre-flight A13): the env of a launch on one scratch home. `HOME`, every `XDG_*`,
 * `GIT_CONFIG_GLOBAL` and `GIT_CONFIG_NOSYSTEM=1`, all from that one root, so nothing the app, its
 * terminals or a spawned CLI does can reach the owner's real home or global git config. The home
 * must already hold its gitconfig: a missing file throws rather than leave git a fallback.
 */
export function scratchHomeEnv(home: string): Record<string, string> {
  const gitconfig = join(home, HOME_GITCONFIG);
  if (!existsSync(gitconfig)) throw new Error(`scratch home has no ${HOME_GITCONFIG}: ${home}`);
  const xdg = join(home, HOME_XDG);
  mkdirSync(xdg, { recursive: true });
  // Every XDG_* points into the home (review M12): the standard four, and any other XDG_* the
  // runner's own env carries (it would otherwise reach the app through launchApp's env merge).
  const xdgEnv: Record<string, string> = {};
  for (const key of Object.keys(process.env)) if (key.startsWith("XDG_")) xdgEnv[key] = join(home, ".xdg", key.toLowerCase());
  for (const [key, rel] of Object.entries(XDG_DIRS)) xdgEnv[key] = join(home, rel);
  xdgEnv.XDG_CONFIG_HOME = xdg;
  for (const dir of Object.values(xdgEnv)) mkdirSync(dir, { recursive: true });
  // The app's login shell (its PATH lookup) and every terminal read their startup files from
  // `ZDOTDIR` (zsh) and `BASH_ENV` / `ENV` (bash, sh): a runner env carrying the owner's would run
  // the owner's rc files under the scratch home. zsh reads the scratch home; bash and sh read none.
  return { HOME: home, ...xdgEnv, ...SHELL_STARTUP_ENV(home), GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1" };
}

/**
 * The git config every scratch home starts with (phase 6's identity, so the app's own commits
 * work): `board.ts`'s `gitScratch` writes the same text.
 */
export const SCRATCH_GITCONFIG_TEXT =
  "[user]\n\tname = Aftermath E2E\n\temail = e2e@aftermath.invalid\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n";

/** Refuses the owner's real home (or anything inside it) as a scratch home. */
function assertNotRealHome(home: string): void {
  const real = realpathSync(homedir());
  mkdirSync(home, { recursive: true });
  const resolved = realpathSync(home);
  if (resolved === real || resolved.startsWith(`${real}/`)) throw new Error(`a launch home must be a scratch dir, not the owner's home: ${home}`);
}

/**
 * The env of any app launch on `home` (I6): the home is created if missing, seeded with the
 * scratch git config when it has none, and every `HOME`/`XDG_*`/`GIT_CONFIG_*` points into it.
 * Every E2E launch, `launchApp` or a direct spawn, starts from this.
 */
export function isolatedHomeEnv(home: string): Record<string, string> {
  assertNotRealHome(home);
  const gitconfig = join(home, HOME_GITCONFIG);
  if (!existsSync(gitconfig)) writeFileSync(gitconfig, SCRATCH_GITCONFIG_TEXT);
  return scratchHomeEnv(home);
}

/** A fresh scratch home in its own temp root (removed with `removeTempRoot`). */
export function makeScratchHome(): { root: string; home: string; env: Record<string, string> } {
  const root = mkdtempSync(join(tmpdir(), "aftermath-e2e-"));
  trackedRoots.add(root);
  const home = join(root, "home");
  return { root, home, env: isolatedHomeEnv(home) };
}

export const removeTempRoot = (root: string): void => {
  // Waits longer each time: a CLI the app asked for its version may still be setting itself up in this HOME.
  rmSync(root, { recursive: true, force: true, maxRetries: 14, retryDelay: 100 });
  trackedRoots.delete(root);
};

/** `-r <file>` per preload module; the packaged probe ignores `-r`, so a preload there is refused. */
function preloadArgs(t: Target, preload: string[] | undefined): string[] {
  if (preload === undefined || preload.length === 0) return [];
  if (t === "packaged") throw new Error("a main-process preload needs a stock-Electron target (payload or dev), not the packaged probe");
  return preload.flatMap((file) => ["-r", file]);
}

export async function launchApp(
  env: Record<string, string> = {},
  /**
   * `home`: the scratch home to run on. Without it the launch still runs on a scratch home (I6):
   * the caller's `env.HOME` when it gives one, the packaged data dir's home, or a fresh one. Only
   * `inheritHome: true` keeps the runner's own `HOME`/`XDG_*`/git config; no test needs it today.
   */
  opts: {
    dataDir?: string;
    target?: Target;
    home?: string;
    inheritHome?: boolean;
    /**
     * Phase 14: modules the stock Electron loads in the main before the app (`-r <file>`), for a
     * main-process probe that must be in place before the app's first line. Stock-Electron targets
     * only: the packaged probe has no `-r`, so asking for it there throws.
     */
    preload?: string[];
  } = {},
  hooks: LaunchHooks = {},
): Promise<Launched> {
  // `opts.target` drives another app than the run's (phase 8 launches the probe from any run).
  const launchTarget = opts.target ?? target();
  const packaged = launchTarget === "packaged";
  // First: a refused target (the packaged guard) must throw before anything is created.
  const entry = appEntry(launchTarget);
  // Phase 9: with `opts.home`, a packaged data dir derives from that home (one HOME per launch).
  const homeDataDir = opts.home !== undefined && packaged ? join(opts.home, PACKAGED_DATA_SUBPATH) : undefined;
  if (homeDataDir !== undefined && opts.dataDir !== undefined && opts.dataDir !== homeDataDir) {
    throw new Error(`a packaged launch with a home keeps its data at ${homeDataDir}, not ${opts.dataDir}`);
  }
  const givenDataDir = opts.dataDir ?? homeDataDir;
  const temp = givenDataDir ? undefined : packaged ? makeTempHome() : makeTempRoot();
  const dataDir = givenDataDir ?? temp!.dataDir;
  // The packaged app ignores AFTERMATH_DATA_DIR: its data lives below HOME. Every launch runs on
  // one scratch home: the given one, the caller's env HOME, the packaged data dir's home, or a
  // fresh one beside the data dir (or in its own temp root when the caller owns the data dir).
  let ownHome: string | undefined;
  const home =
    opts.home ??
    env.HOME ??
    (packaged
      ? homeOfDataDir(dataDir)
      : temp !== undefined
        ? join(temp.root, "home")
        : (ownHome = mkdtempSync(join(tmpdir(), "aftermath-e2e-home-"))));
  const location: Record<string, string> = {
    ...(packaged ? { HOME: homeOfDataDir(dataDir) } : { AFTERMATH_DATA_DIR: dataDir }),
    ...(opts.inheritHome === true ? {} : isolatedHomeEnv(home)),
  };
  const removeTemp = () => {
    if (temp) removeTempRoot(temp.root);
    if (ownHome !== undefined) rmSync(ownHome, { recursive: true, force: true });
  };
  let app: ElectronApplication;
  const serverLog = () => (opts.inheritHome === true ? "" : readFileOr(join(home, "Library", "Logs", "Aftermath", "server.log")));
  const logBefore = serverLog().length;
  const launchedAt = Date.now();
  try {
    app = await _electron.launch({
      executablePath: entry.executablePath,
      args: [...preloadArgs(launchTarget, opts.preload), ...entry.args],
      // The hidden switch is spread last for the unpackaged targets: no caller env can turn it
      // off (the packaged app ignores it; the probe hides through its preload).
      env: {
        ...(process.env as Record<string, string>),
        ...E2E_HIDDEN_ENV,
        ...location,
        // Kanban agent pipeline: off unless a spec asks for it (`"on"`), so board specs written
        // before it keep today's behaviour (a completed run parks in Review).
        AFTERMATH_TEST_PIPELINE_DEFAULT: "off",
        // New owner chats: sandboxed unless a spec asks otherwise, as before Settings › Sandbox's
        // "new chats" switch (shipped default off). A spec testing that default passes `""`.
        AFTERMATH_TEST_NEW_CHAT_SANDBOX: "on",
        // First-launch onboarding: counted as done unless a spec asks for it (`""`), so specs
        // written before it never find it over the window.
        AFTERMATH_TEST_ONBOARDING: "off",
        // The app's build time, unknown unless a spec sets one: the payload is built before the
        // run, so a harness card a spec moves to Done would otherwise read the app as stale and
        // reports would reopen nothing (`builtBeforeLastFix`). A packaged app strips it.
        AFTERMATH_BUILT_AT: "",
        // No account sign-in unless a spec points the app at its fake Worker: unset, the app
        // would use the live one (https://auth.getaftermath.co).
        AFTERMATH_AUTH_URL: "none",
        ...env,
        ...(packaged ? {} : E2E_HIDDEN_ENV),
      },
    });
  } catch (error) {
    removeTemp();
    throw error;
  }
  let output = "";
  const collect = (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    output += text;
    hooks.onChunk?.(text, Date.now());
  };
  app.process().stdout?.on("data", collect);
  app.process().stderr?.on("data", collect);
  const cleanup = async () => {
    await closeWithin(app, CLEANUP_CLOSE_MS);
    removeTemp();
  };
  let page: Page;
  try {
    page = await app.firstWindow();
  } catch (error) {
    // Nothing else holds this app: close it and drop the temp dir before rethrowing.
    await cleanup();
    throw error;
  }
  // The packaged app ignores test switches, so its first launch shows onboarding for real (or, on
  // data with projects, its one-time offer): skipped in the background as soon as it shows, so the
  // packaged specs find the window as before. Nothing shows: the click simply times out. A launch
  // that asks for onboarding (`AFTERMATH_TEST_ONBOARDING: ""`, the onboarding specs) is left alone:
  // skipping it there would close the very dialog or offer the spec is testing.
  if (packaged && env.AFTERMATH_TEST_ONBOARDING !== "") {
    // The steps have no Skip setup of their own: Escape steps them aside, the paused card ends them.
    void (async () => {
      const shown = page.locator('[data-testid="onboarding"], [data-testid="onboarding-offer-dismiss"]').first();
      await shown.waitFor({ timeout: PACKAGED_ONBOARDING_MS });
      if ((await shown.getAttribute("data-testid")) === "onboarding") {
        await page.keyboard.press("Escape");
        await page.getByTestId("onboarding-skip-all").click({ timeout: PACKAGED_ONBOARDING_MS });
      } else await shown.click({ timeout: PACKAGED_ONBOARDING_MS });
    })().catch(() => undefined);
  }
  // The server tees every line it prints into its log (packages/server/src/server-log.ts).
  const bootLog = () => {
    const log = serverLog();
    // Shorter than before the launch: rotated meanwhile, so all of it is this launch's.
    return log.length < logBefore ? log : log.slice(logBefore);
  };
  return { app, page, dataDir, output: () => output, serverLog, bootLog, cleanup, launchedAt };
}

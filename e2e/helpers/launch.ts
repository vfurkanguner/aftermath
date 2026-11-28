import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, type ElectronApplication, type Page } from "@playwright/test";
import { appEntry, PACKAGED_DATA_SUBPATH, stockElectron, target, type Target } from "./target";

export { appEntry } from "./target";

/** Absolute path of the stock Electron binary installed for apps/desktop (the payload and dev hosts). */
export const electronBinary = stockElectron;

/** Every launched app keeps its window hidden and unfocused: runs never take over the screen. */
export const E2E_HIDDEN_ENV = { AFTERMATH_E2E_HIDDEN: "1" } as const;

export type Launched = {
  app: ElectronApplication;
  page: Page;
  /**
   * Not-yet-existing subdir of a temp dir; the app must create it. For the `packaged` target it is
   * `<HOME>/Library/Application Support/Aftermath` of the temp `HOME`.
   */
  dataDir: string;
  /** Everything the main process (and the server it inherits stdio to) wrote so far. */
  output: () => string;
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
  return { HOME: home, ...xdgEnv, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1" };
}

export const removeTempRoot = (root: string): void => {
  rmSync(root, { recursive: true, force: true });
  trackedRoots.delete(root);
};

export async function launchApp(
  env: Record<string, string> = {},
  opts: { dataDir?: string; target?: Target; home?: string } = {},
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
  // The packaged app ignores AFTERMATH_DATA_DIR: its data lives below HOME.
  const location: Record<string, string> = {
    ...(packaged ? { HOME: homeOfDataDir(dataDir) } : { AFTERMATH_DATA_DIR: dataDir }),
    ...(opts.home === undefined ? {} : scratchHomeEnv(opts.home)),
  };
  const removeTemp = () => {
    if (temp) removeTempRoot(temp.root);
  };
  let app: ElectronApplication;
  const launchedAt = Date.now();
  try {
    app = await _electron.launch({
      executablePath: entry.executablePath,
      args: entry.args,
      env: {
        ...(process.env as Record<string, string>),
        ...E2E_HIDDEN_ENV,
        ...location,
        ...env,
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
    await app.close().catch(() => undefined);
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
  return { app, page, dataDir, output: () => output, cleanup, launchedAt };
}

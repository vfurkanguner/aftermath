import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron, type ElectronApplication, type Page } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
export const MAIN_JS = join(repoRoot, "apps/desktop/dist/main.js");

/** Absolute path of the Electron binary installed for apps/desktop. */
export const electronBinary = (): string =>
  createRequire(join(repoRoot, "apps/desktop/package.json"))("electron") as string;

/** Every launched app keeps its window hidden and unfocused: runs never take over the screen. */
export const E2E_HIDDEN_ENV = { AFTERMATH_E2E_HIDDEN: "1" } as const;

export type Launched = {
  app: ElectronApplication;
  page: Page;
  /** Not-yet-existing subdir of a temp dir; the app must create it. */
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

export const removeTempRoot = (root: string): void => {
  rmSync(root, { recursive: true, force: true });
  trackedRoots.delete(root);
};

export async function launchApp(
  env: Record<string, string> = {},
  opts: { dataDir?: string } = {},
  hooks: LaunchHooks = {},
): Promise<Launched> {
  const temp = opts.dataDir ? undefined : makeTempRoot();
  const dataDir = opts.dataDir ?? temp!.dataDir;
  const removeTemp = () => {
    if (temp) removeTempRoot(temp.root);
  };
  let app: ElectronApplication;
  const launchedAt = Date.now();
  try {
    app = await _electron.launch({
      executablePath: electronBinary(),
      args: [MAIN_JS],
      env: {
        ...(process.env as Record<string, string>),
        ...E2E_HIDDEN_ENV,
        AFTERMATH_DATA_DIR: dataDir,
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

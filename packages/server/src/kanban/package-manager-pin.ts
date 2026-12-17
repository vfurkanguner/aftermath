import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import type { ProjectPackageManager } from "@aftermath/contracts";

/*
 * AFT-576: the board installs with the project's own package manager. An owner's repo said
 * `"packageManager": "pnpm@10.18.2"`, the board ran the pnpm 11 on its PATH, the install failed,
 * and the failure was retried silently for hours.
 *
 * - The pin: the checkout's root package.json `packageManager` (`pnpm@10.18.2`, a `+sha…` suffix
 *   dropped), else its `devEngines.packageManager` (`{ name, version }`). Only an exact version of
 *   a manager corepack runs (pnpm, yarn, npm); anything else is no pin (today's behaviour: the
 *   project profile's manager, from PATH).
 * - How it runs: through corepack (`corepack pnpm@10.18.2 …`), its cache under the data dir
 *   (`setCorepackHome`), never prompting. Corepack is no longer bundled with Node 25+: without
 *   it, the PATH's manager is used only when it is exactly the pinned version; otherwise nothing
 *   runs and the step fails with the mismatch named (`mismatchReason`).
 * - Fetching: the board's installs run outside the sandbox, so corepack fetches a version it does
 *   not have on first use (`ensurePinnedManager`); a step that runs offline gets
 *   `COREPACK_ENABLE_NETWORK=0` once that fetch is done (`pinnedEnv({ offline: true })`).
 * - Only the checkout's pin is read: a card's change of it is the owner's to merge (the merge's
 *   dependency step refuses it, `prepareDependencies`), so a card never picks the binary the
 *   harness runs.
 */

export const COREPACK_MANAGERS = ["pnpm", "yarn", "npm"] as const;
export type CorepackManager = (typeof COREPACK_MANAGERS)[number];

export interface PinnedManager {
  readonly name: CorepackManager;
  /** An exact version (`10.18.2`, `4.0.0-rc.1`). */
  readonly version: string;
  /** Where it was read. */
  readonly source: "packageManager" | "devEngines";
}

/** `pnpm@10.18.2` */
export const pinSpec = (pin: PinnedManager): string => `${pin.name}@${pin.version}`;

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const pinOf = (name: unknown, version: unknown, source: PinnedManager["source"]): PinnedManager | null => {
  if (typeof name !== "string" || typeof version !== "string") return null;
  if (!(COREPACK_MANAGERS as ReadonlyArray<string>).includes(name)) return null;
  const v = version.trim().replace(/^v/, "");
  return EXACT_VERSION.test(v) ? { name: name as CorepackManager, version: v, source } : null;
};

/** The pin of a parsed root package.json (null: none, or not one corepack can run exactly). */
export const parsePinnedManager = (pkg: unknown): PinnedManager | null => {
  if (typeof pkg !== "object" || pkg === null || Array.isArray(pkg)) return null;
  const { packageManager, devEngines } = pkg as { packageManager?: unknown; devEngines?: unknown };
  if (typeof packageManager === "string") {
    const m = /^([a-z]+)@([^+\s]+)(?:\+.*)?$/.exec(packageManager.trim());
    if (m !== null) return pinOf(m[1], m[2], "packageManager");
    return null;
  }
  if (typeof devEngines === "object" && devEngines !== null) {
    const raw = (devEngines as { packageManager?: unknown }).packageManager;
    const entry = Array.isArray(raw) ? raw[0] : raw;
    if (typeof entry === "object" && entry !== null) {
      const { name, version } = entry as { name?: unknown; version?: unknown };
      return pinOf(name, version, "devEngines");
    }
  }
  return null;
};

/** The checkout's pin (its root package.json); null when none or unreadable. */
export const readPinnedManager = async (root: string): Promise<PinnedManager | null> => {
  try {
    return parsePinnedManager(JSON.parse(await readFile(join(root, "package.json"), "utf8")));
  } catch {
    return null;
  }
};

// ------------------------------------------------------------------------------------- corepack

let corepackHome: string | null = null;

/** At boot: corepack's cache goes under the data dir (`<dataDir>/corepack`). */
export const setCorepackHome = (dataDir: string): void => {
  corepackHome = join(dataDir, "corepack");
};

/** The env every corepack run gets: the data dir's cache, no prompt, no pinning of the project. */
export const corepackEnv = (p: { readonly offline?: boolean } = {}): Record<string, string> => ({
  COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  COREPACK_ENABLE_AUTO_PIN: "0",
  ...(corepackHome === null ? {} : { COREPACK_HOME: corepackHome }),
  ...(p.offline === true ? { COREPACK_ENABLE_NETWORK: "0" } : {}),
});

const isExecutable = (path: string) =>
  access(path, constants.X_OK).then(
    () => true,
    () => false,
  );

/** The corepack binary: on PATH, else beside the running node. Null when there is none. */
export const findCorepack = async (env: NodeJS.ProcessEnv = process.env): Promise<string | null> => {
  const dirs = [...(env["PATH"] ?? "").split(delimiter).filter((d) => d !== ""), dirname(process.execPath)];
  for (const dir of dirs) {
    const candidate = join(dir, "corepack");
    if (await isExecutable(candidate)) return candidate;
  }
  return null;
};

const run = (file: string, args: ReadonlyArray<string>, env: Record<string, string>, cwd?: string) =>
  new Promise<{ readonly ok: boolean; readonly out: string }>((resolve) => {
    execFile(
      file,
      [...args],
      { env: { ...process.env, ...env }, timeout: 5 * 60_000, maxBuffer: 4 * 1024 * 1024, ...(cwd === undefined ? {} : { cwd }) },
      (error, stdout, stderr) => resolve({ ok: error === null, out: `${stdout}${stderr}`.trim() }),
    );
  });

/** The version of `name` on PATH (`pnpm --version`), or null when it does not run. */
export const pathVersion = async (name: string, cwd?: string): Promise<string | null> => {
  // Corepack's shims and pnpm itself would switch to the project's pin: ask for the PATH's own.
  const r = await run(name, ["--version"], { COREPACK_ENABLE_STRICT: "0", npm_config_manage_package_manager_versions: "false" }, cwd);
  const v = r.out.split("\n").pop()?.trim() ?? "";
  return r.ok && /^\d+\.\d+/.test(v) ? v : null;
};

/** How the board runs a project's package manager. */
export type ManagerResolution =
  /** No pin: today's behaviour (the profile's manager from PATH). */
  | { readonly kind: "unpinned" }
  /** The pin through corepack. */
  | { readonly kind: "corepack"; readonly pin: PinnedManager; readonly corepack: string }
  /** No corepack, but the PATH's manager is exactly the pin. */
  | { readonly kind: "on-path"; readonly pin: PinnedManager }
  /** No corepack, and the PATH's manager is another version (or none): nothing runs. */
  | { readonly kind: "unavailable"; readonly pin: PinnedManager; readonly found: string | null };

/** TEST seam for `resolveManager`. */
export interface ManagerProbe {
  readonly corepack: () => Promise<string | null>;
  readonly version: (name: CorepackManager) => Promise<string | null>;
}

const defaultProbe = (cwd?: string): ManagerProbe => ({ corepack: () => findCorepack(), version: (name) => pathVersion(name, cwd) });

/** How to run the checkout's pinned manager (above). */
export const resolveManager = async (pin: PinnedManager | null, probe: ManagerProbe = defaultProbe()): Promise<ManagerResolution> => {
  if (pin === null) return { kind: "unpinned" };
  const corepack = await probe.corepack();
  if (corepack !== null) return { kind: "corepack", pin, corepack };
  const found = await probe.version(pin.name);
  return found === pin.version ? { kind: "on-path", pin } : { kind: "unavailable", pin, found };
};

/** The pin and how it runs, for the checkout at `root`. */
export const resolveProjectManager = async (root: string, probe?: ManagerProbe): Promise<ManagerResolution> =>
  resolveManager(await readPinnedManager(root), probe ?? defaultProbe(root));

const shellQuote = (s: string) => (/^[\w./@:+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/**
 * The shell command that runs `name` with `args` as resolved: `'<corepack>' pnpm@10.18.2 <args>`
 * through corepack, `<name> <args>` otherwise.
 */
export const managerCommand = (res: ManagerResolution, name: string, args: string): string =>
  res.kind === "corepack" ? `${shellQuote(res.corepack)} ${pinSpec(res.pin)} ${args}` : `${name} ${args}`;

/** The env a run of the resolved manager gets (corepack's; offline once fetched). */
export const pinnedEnv = (res: ManagerResolution, p: { readonly offline?: boolean } = {}): Record<string, string> =>
  res.kind === "corepack" ? corepackEnv(p) : {};

/** The manager the board runs for a project whose profile names `profilePm`. */
export const effectiveManager = (res: ManagerResolution, profilePm: ProjectPackageManager): ProjectPackageManager =>
  res.kind === "unpinned" ? profilePm : res.pin.name;

/** The words of a mismatch: what the project wants, what the board has. */
export const mismatchReason = (pin: PinnedManager, found: string | null): string =>
  `Package manager mismatch: the project wants ${pinSpec(pin)}, ` +
  (found === null ? `the board has no ${pin.name}` : `the board has ${pin.name} ${found}`) +
  ` and no corepack to run ${pinSpec(pin)} (install corepack: \`npm install -g corepack\`), then Retry`;

/**
 * Before a step that may run offline: corepack fetches the pinned version once, outside the
 * sandbox (`<corepack> pnpm@x --version`). Null when it is there; else the failure's words.
 */
export const ensurePinnedManager = async (res: ManagerResolution, cwd?: string): Promise<string | null> => {
  if (res.kind === "unavailable") return mismatchReason(res.pin, res.found);
  if (res.kind !== "corepack") return null;
  const r = await run(res.corepack, [pinSpec(res.pin), "--version"], corepackEnv(), cwd);
  return r.ok ? null : `corepack could not fetch ${pinSpec(res.pin)}:\n\n${r.out.split("\n").slice(-10).join("\n")}`;
};

/**
 * A PATH folder whose `<name>` runs the pin through corepack, for the owner's own commands (the
 * worktree setup): `{ PATH }` to prepend, or {} when nothing is pinned through corepack.
 */
export const shimPath = async (res: ManagerResolution, basePath: string = process.env["PATH"] ?? ""): Promise<Record<string, string>> => {
  if (res.kind !== "corepack" || corepackHome === null) return {};
  const dir = join(corepackHome, "shims", pinSpec(res.pin));
  await mkdir(dir, { recursive: true });
  const script = `#!/bin/sh\nexec ${shellQuote(res.corepack)} ${pinSpec(res.pin)} "$@"\n`;
  const file = join(dir, res.pin.name);
  const now = await readFile(file, "utf8").catch(() => null);
  if (now !== script) await writeFile(file, script);
  await chmod(file, 0o755);
  return { PATH: basePath === "" ? dir : `${dir}${delimiter}${basePath}` };
};

/** Where a sandboxed run's copy of the pinned version goes, in the tree it runs in. */
export const SANDBOX_COREPACK_DIR = join("node_modules", ".cache", "aftermath-corepack");

const cloneTree = (from: string, to: string) =>
  new Promise<boolean>((resolve) => {
    execFile("/bin/cp", ["-Rc", from, to], { timeout: 5 * 60_000 }, (error) => resolve(error === null));
  });

/** TEST seam for `sandboxedPinnedEnv`. */
export interface SandboxedPinDeps {
  readonly ensure: (res: ManagerResolution, root: string) => Promise<string | null>;
  readonly home: () => string | null;
}

/**
 * AFT-576: the env of a SANDBOXED run in `tree` (the merge checks) that runs the project's pinned
 * manager. The sandbox can read nothing under the data dir (corepack's cache there), so the
 * version is fetched first, outside it (`ensurePinnedManager`), then copied into the tree
 * (`SANDBOX_COREPACK_DIR`, an APFS clone; made again each time, the checks run card code), with a
 * shim first on PATH and corepack told to stay offline. `{ ok: false }`: the pin cannot run (the
 * mismatch named) or could not be fetched or copied. Unpinned, or on PATH: no change.
 */
export const sandboxedPinnedEnv = async (
  res: ManagerResolution,
  root: string,
  tree: string,
  basePath: string = process.env["PATH"] ?? "",
  deps: SandboxedPinDeps = { ensure: (r, at) => ensurePinnedManager(r, at), home: () => corepackHome },
): Promise<{ readonly ok: true; readonly env: Record<string, string> } | { readonly ok: false; readonly reason: string }> => {
  const notReady = await deps.ensure(res, root);
  if (notReady !== null) return { ok: false, reason: notReady };
  if (res.kind !== "corepack") return { ok: true, env: {} };
  const source = deps.home();
  if (source === null) return { ok: true, env: corepackEnv() };
  const home = join(tree, SANDBOX_COREPACK_DIR);
  const versionDir = join("v1", res.pin.name, res.pin.version);
  const failed = { ok: false, reason: `The harness could not copy ${pinSpec(res.pin)} into the merge worktree for its checks` } as const;
  try {
    await rm(home, { recursive: true, force: true });
    await mkdir(join(home, "v1", res.pin.name), { recursive: true });
    if (!(await cloneTree(join(source, versionDir), join(home, versionDir)))) return failed;
    const shims = join(home, "shims");
    await mkdir(shims, { recursive: true });
    await writeFile(join(shims, res.pin.name), `#!/bin/sh\nexec ${shellQuote(res.corepack)} ${pinSpec(res.pin)} "$@"\n`);
    await chmod(join(shims, res.pin.name), 0o755);
    return {
      ok: true,
      env: {
        COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
        COREPACK_ENABLE_AUTO_PIN: "0",
        COREPACK_ENABLE_NETWORK: "0",
        COREPACK_HOME: home,
        PATH: basePath === "" ? shims : `${shims}${delimiter}${basePath}`,
      },
    };
  } catch {
    return failed;
  }
};

/** What the board ran, for a failure's words: `pnpm@10.18.2 (corepack)`, `pnpm 11.2.0 (PATH)`. */
export const ranDescription = async (res: ManagerResolution, name: string, cwd?: string): Promise<string> => {
  if (res.kind === "corepack") return `${pinSpec(res.pin)} (through corepack)`;
  if (res.kind === "on-path") return `${pinSpec(res.pin)} (from PATH)`;
  if (res.kind === "unavailable") return `nothing (${res.found === null ? `no ${name}` : `${name} ${res.found}`} on PATH)`;
  const v = await pathVersion(name, cwd);
  return v === null ? `${name} (from PATH, version unknown)` : `${name} ${v} (from PATH)`;
};

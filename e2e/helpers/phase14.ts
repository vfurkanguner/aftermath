import { createDecipheriv } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import { makeBoardRepo } from "./board";
import { launchApp, makeTempHome, removeTempRoot, type Launched } from "./launch";
import { addProject, FIXTURES_DIR } from "./project";
import { createReporter } from "./report";
import { target } from "./target";

/*
 * Phase 14 helpers (remote access): the reporter and the instance rig. An instance (`A`, `B`, `C`)
 * is one app on its own scratch HOME, data dir, file-backed Keychain stand-in
 * (`AFTERMATH_TEST_KEYCHAIN`), fixture git project and scripted agent, its window hidden: no
 * instance ever reaches the owner's HOME, Keychain or a live model. `scanForSecrets` lists every
 * place a known secret shows up in plain text (utf-8 or utf-16, as Chromium's stores keep it).
 */

export const PHASE = "phase-14";
export const p14 = createReporter(PHASE);

export const UI_MS = 10_000;
/** `apps/desktop/src/keychain.ts`: the ciphertext folder in the data dir and its files. */
export const KEYCHAIN_DIR = "keychain";
export const DATA_KEY_FILE = "data-key.bin";
export const ACCOUNT_TOKEN_FILE = "account-token.bin";
/** The SQLite database in a data dir (contracts `DB_FILE`). */
export const DB_FILE = "aftermath.db";
/** contracts `DATA_KEY_BYTES`: the data key is an AES-256 key. */
export const DATA_KEY_BYTES = 32;
/** The main's ready line (`apps/desktop/src/main.ts`). */
const READY_LINE = /\[desktop\] server ready on port (\d+)/g;
const PORT_WAIT_MS = 10_000;
const PORT_POLL_MS = 100;
const here = dirname(fileURLToPath(import.meta.url));
/** Test-only main-process probe (loaded with `preload`, i.e. `-r`) that counts and refuses every real `safeStorage` call. */
export const SAFE_STORAGE_PROBE = resolve(here, "safe-storage-probe.cjs");
export const SAFE_STORAGE_CALLS_GLOBAL = "__aftermathSafeStorageCalls";
export const SAFE_STORAGE_MARK_GLOBAL = "__aftermathSafeStorageProbe";

export type InstanceName = "A" | "B" | "C";

export type Instance = Launched & {
  name: InstanceName;
  home: string;
  keychainDir: string;
  repo: string;
  /** The loopback server's port, read from the main's ready line (the newest one: a respawn reprints it). */
  serverPort(): Promise<number>;
};

/** Where an instance lives on disk; a relaunch reuses all of it. */
type Paths = { root: string; home: string; dataDir: string; keychainDir: string; repo: string };

const pathsOf = new WeakMap<Instance, Paths & { env: Record<string, string>; preload: string[] }>();
const roots = new Set<string>();
const repos = new Set<string>();

const launchOn = async (
  name: InstanceName,
  paths: Paths,
  env: Record<string, string>,
  preload: string[] = [],
): Promise<Instance> => {
  const launched = await launchApp(
    {
      AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR,
      AFTERMATH_TEST_DIAGNOSTICS: "1",
      AFTERMATH_TEST_KEYCHAIN: paths.keychainDir,
      ...env,
    },
    { dataDir: paths.dataDir, home: paths.home, preload },
  );
  const serverPort = async (): Promise<number> => {
    const deadline = Date.now() + PORT_WAIT_MS;
    for (;;) {
      const ports = [...launched.output().matchAll(READY_LINE)].map((m) => Number(m[1]));
      const port = ports.at(-1);
      if (port !== undefined && Number.isInteger(port) && port > 0) return port;
      if (Date.now() > deadline) throw new Error(`instance ${name}: no server ready line`);
      await new Promise((r) => setTimeout(r, PORT_POLL_MS));
    }
  };
  const instance: Instance = {
    ...launched,
    name,
    home: paths.home,
    keychainDir: paths.keychainDir,
    repo: paths.repo,
    serverPort,
  };
  pathsOf.set(instance, { ...paths, env, preload });
  return instance;
};

/**
 * A fresh instance: its own temp HOME (`makeTempHome`), data dir, Keychain stand-in dir and
 * committed fixture repo, added as a project. `env` adds to the rig's switches.
 */
export async function launchInstance(
  name: InstanceName,
  opts: { env?: Record<string, string>; preload?: string[] } = {},
): Promise<Instance> {
  const { root, home, dataDir: homeDataDir } = makeTempHome();
  roots.add(root);
  // A dev or payload server refuses the packaged data dir's spelling; only the packaged target keeps its data below HOME.
  const dataDir = target() === "packaged" ? homeDataDir : join(root, "data");
  const keychainDir = join(root, "keychain-stand-in");
  mkdirSync(keychainDir, { recursive: true, mode: 0o700 });
  const repo = makeBoardRepo();
  repos.add(dirname(repo));
  const instance = await launchOn(name, { root, home, dataDir, keychainDir, repo }, opts.env ?? {}, opts.preload ?? []);
  await addProject(instance, repo);
  return instance;
}

/** Closes the app and starts it again on the same HOME, data dir, stand-in and env. */
export async function relaunchInstance(
  inst: Instance,
  opts: { ready?: boolean; env?: Record<string, string>; beforeLaunch?: () => Promise<void> | void } = {},
): Promise<Instance> {
  const paths = pathsOf.get(inst);
  if (paths === undefined) throw new Error(`instance ${inst.name} was not launched by the rig`);
  await inst.app.close();
  // Phase 14 Task 8: work done while the app is down (take its LAN port, edit its database), and
  // switches for the next launch only (a fresh LAN tap file).
  await opts.beforeLaunch?.();
  const next = await launchOn(inst.name, paths, { ...paths.env, ...(opts.env ?? {}) }, paths.preload);
  // The app is up (workspace loaded, shortcuts live) once its project's accordion is back (in either tab). `ready:
  // false` is for a launch expected to stop at the boot-failure page.
  if (opts.ready !== false) await expect(next.page.getByTestId("sidebar-project").first()).toBeAttached({ timeout: UI_MS });
  return next;
}

/** `apps/desktop/src/keychain.ts`: while this file is in the stand-in dir, the stand-in refuses every call (a Keychain Deny). */
export const STAND_IN_REFUSE_FILE = "refuse";
/** The stand-in refuses only its next call, then removes this file (a transient Keychain failure). */
export const STAND_IN_REFUSE_ONCE_FILE = "refuse-once";
/** `keychain.ts`: the boot-failure code when the data key file cannot be read (an I/O error). */
export const KEYCHAIN_READ_FAILED = "keychain-read-failed";
/** The stand-in's own key file (the rig's stand-in dir; `.aftermath-probe-keychain/` in a probe's HOME). */
export const STAND_IN_KEY_FILE = "stand-in.key";
/** `e2e/helpers/hide-window.cjs`: the packaged probe's stand-in dir below its scratch HOME. */
export const PROBE_KEYCHAIN_DIR = ".aftermath-probe-keychain";
/** The boot-failure page (`apps/desktop/src/window.ts` `ENGINE_NOT_STARTED_TITLE`) and the Keychain refusal's code. */
export const BOOT_FAILED_TITLE = "Aftermath’s engine didn’t start";
export const KEYCHAIN_UNAVAILABLE = "keychain-unavailable";
/** The stand-ins' layout (AES-256-GCM): iv | tag | ciphertext. */
const STAND_IN_IV_BYTES = 12;
const STAND_IN_TAG_BYTES = 16;

/** Opens a stand-in ciphertext with its key file, as the test's own check of what the app wrote. */
export function openStandIn(keyFile: string, sealedFile: string): string {
  const key = readFileSync(keyFile);
  const sealed = readFileSync(sealedFile);
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, STAND_IN_IV_BYTES));
  decipher.setAuthTag(sealed.subarray(STAND_IN_IV_BYTES, STAND_IN_IV_BYTES + STAND_IN_TAG_BYTES));
  return Buffer.concat([decipher.update(sealed.subarray(STAND_IN_IV_BYTES + STAND_IN_TAG_BYTES)), decipher.final()]).toString("utf8");
}

/** Closes the apps and removes every root and repo the rig made. */
export async function disposeInstances(instances: readonly (Instance | undefined)[]): Promise<void> {
  for (const inst of instances) if (inst !== undefined) await inst.cleanup().catch(() => undefined);
  for (const root of roots) removeTempRoot(root);
  for (const repo of repos) rmSync(repo, { recursive: true, force: true });
  roots.clear();
  repos.clear();
}

const filesUnder = (dir: string): string[] => {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue; // gone between the listing and the stat (a WAL checkpoint, a lock file)
    }
    if (st.isDirectory()) out.push(...filesUnder(full));
    else if (st.isFile()) out.push(full);
  }
  return out;
};

const encodings = (secret: string): Buffer[] => [Buffer.from(secret, "utf8"), Buffer.from(secret, "utf16le")];

/**
 * Every place one of `secrets` appears in plain text: `data:<relative path>` for a file of the data
 * dir (the database, its WAL, logs, the Electron profile, the Keychain ciphertexts),
 * `stand-in:<relative path>` for the Keychain stand-in dir, and `output` for the main's and the
 * server's stdout/stderr. Empty when none does.
 */
export function scanForSecrets(inst: Instance, secrets: string[]): string[] {
  const hits: string[] = [];
  const needles = secrets.filter((s) => s.length > 0).flatMap(encodings);
  const scan = (label: string, base: string): void => {
    for (const file of filesUnder(base)) {
      let bytes: Buffer;
      try {
        bytes = readFileSync(file);
      } catch {
        continue;
      }
      if (needles.some((n) => bytes.includes(n))) hits.push(`${label}:${relative(base, file)}`);
    }
  };
  scan("data", inst.dataDir);
  scan("stand-in", inst.keychainDir);
  if (secrets.some((s) => s.length > 0 && inst.output().includes(s))) hits.push("output");
  return hits;
}

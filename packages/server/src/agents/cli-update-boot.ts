import { execFile, spawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import { accessSync, closeSync, constants, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentId } from "@aftermath/contracts";
import { Effect, Scope } from "effect";
import { cliEnv } from "../accounts/account-cli.js";
import type { AccountServiceShape } from "../accounts/account-service.js";
import { childPathDirs, loginPathReady } from "../login-path.js";
import type { SettingsServiceShape } from "../settings/settings-service.js";
import { type CliUpdater, makeCliUpdater, UPDATABLE_CLIS } from "./cli-update.js";
import type { AgentRegistry } from "./registry.js";

/* The CLI updater's real deps (`cli-update.ts`), and its clock. Packaged app only. */

/** The last update's output, kept in the data dir (each run writes it anew). */
const OUTPUT_FILE = "agent-cli-update.log";
/** The update going now (`leftoverUpdate`). */
const RUNNING_FILE = "agent-cli-update.json";
const FIRST_TICK_MS = 5_000;
const TICK_MS = 60_000;
const UPDATE_TIMEOUT_MS = 10 * 60_000;
const VERSION_TIMEOUT_MS = 10_000;

const log = (line: string): void => console.error(`[server] agent cli: ${line}`);

/** `command` on the PATH the agents get; null when missing or inside an app that updates it itself. */
export const findCli = (command: string, dirs: ReadonlyArray<string>): string | null => {
  for (const dir of dirs) {
    const path = join(dir, command);
    try {
      if (!statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      return realpathSync(path).includes(".app/Contents/") ? null : path;
    } catch {
      // Not in this dir.
    }
  }
  return null;
};

export const cliVersion = (path: string, timeoutMs: number = VERSION_TIMEOUT_MS): Promise<string | null> =>
  new Promise((resolve) => {
    // Its own deadline too: a grandchild that keeps stdout open would hold execFile's answer back.
    const late = setTimeout(() => resolve(null), timeoutMs + 1_000);
    execFile(path, ["--version"], { cwd: "/", env: cliEnv(), timeout: timeoutMs, killSignal: "SIGKILL" }, (error, stdout) => {
      clearTimeout(late);
      resolve(error === null ? (/\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? null) : null);
    });
  });

const readOutput = (file: string): string => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

/**
 * Runs the CLI's updater in its own process group, writing to a file: quitting Aftermath does not
 * cut a half-done install. One that hangs is ended after `timeoutMs`, with what it started.
 */
export const runCliUpdate = (
  path: string,
  args: ReadonlyArray<string>,
  outputFile: string,
  opts: { readonly timeoutMs?: number; readonly onStarted?: (pid: number) => void } = {},
): Promise<{ ok: boolean; output: string }> =>
  new Promise((resolve, reject) => {
    const out = openSync(outputFile, "w", 0o600);
    const child = spawn(path, [...args], { cwd: "/", env: cliEnv(), detached: true, stdio: ["ignore", out, out] });
    closeSync(out);
    child.unref();
    if (child.pid !== undefined) opts.onStarted?.(child.pid);
    const timer = setTimeout(() => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    }, opts.timeoutMs ?? UPDATE_TIMEOUT_MS);
    timer.unref();
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, output: readOutput(outputFile) });
    });
  });

/** Which update is going (`{agent, pid, at}`), for the app's next run: an update outlives a quit. */
const note = (file: string, value: { agent: AgentId; pid: number; at: number } | null): void => {
  try {
    if (value === null) rmSync(file, { force: true });
    else writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  } catch {
    log("update not noted");
  }
};

/** The update the app's last run left going, resolved once it ended; null: none. */
export const leftoverUpdate = (file: string, now: number = Date.now()): { agent: AgentId; done: Promise<void> } | null => {
  let left: { agent?: unknown; pid?: unknown; at?: unknown };
  try {
    left = JSON.parse(readFileSync(file, "utf8")) as typeof left;
  } catch {
    return null;
  }
  const { agent, pid, at } = left;
  const cli = UPDATABLE_CLIS.find((c) => c.agent === agent);
  // Older than any update may run: the pid is someone else's by now.
  if (cli === undefined || typeof pid !== "number" || pid <= 1 || typeof at !== "number" || now - at > UPDATE_TIMEOUT_MS) return null;
  const going = (): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  if (!going()) return null;
  const done = new Promise<void>((resolve) => {
    const poll = setInterval(() => {
      if (going() && Date.now() - at <= UPDATE_TIMEOUT_MS) return;
      clearInterval(poll);
      resolve();
    }, 500);
    poll.unref();
  });
  return { agent: cli.agent, done };
};

export const startCliUpdates = (p: {
  readonly dataDir: string;
  readonly registry: AgentRegistry["Service"];
  readonly accounts: AccountServiceShape;
  readonly settings: SettingsServiceShape;
  readonly scope: Scope.Scope;
}): Effect.Effect<CliUpdater> =>
  Effect.gen(function* () {
    const { accounts, registry, settings } = p;
    const runningFile = join(p.dataDir, RUNNING_FILE);
    const updater = makeCliUpdater({
      enabled: () => settings.get().agentCli.autoUpdate,
      find: (command) => findCli(command, childPathDirs()),
      env: process.env,
      version: cliVersion,
      update: (agent, path, args) =>
        runCliUpdate(path, args, join(p.dataDir, OUTPUT_FILE), {
          onStarted: (pid) => note(runningFile, { agent, pid, at: Date.now() }),
        }).finally(() => note(runningFile, null)),
      leftover: leftoverUpdate(runningFile),
      online: () =>
        lookup("github.com").then(
          () => true,
          () => false,
        ),
      busy: (agent) => registry.get(agent).cliBusy?.() ?? false,
      replaced: (agent) => registry.get(agent).cliReplaced?.(),
      // As the account new threads start on: each account has its own catalog.
      refreshModels: (agent) =>
        Effect.runPromise(accounts.defaultFor(agent).pipe(Effect.flatMap((a) => accounts.contextFor(a.id)))).then((account) =>
          registry.get(agent).refreshModels?.(account),
        ),
      agents: registry.list,
      publish: (status) => void Effect.runPromise(settings.setAgentCliStatus(status)).catch(() => log("status not published")),
      now: Date.now,
      log,
    });
    registry.setCliGate(updater.gate);
    // The login shell's PATH first: without it a CLI from npm or Homebrew is not found.
    const tick = () => void loginPathReady().then(updater.tick);
    const first = setTimeout(tick, FIRST_TICK_MS);
    const every = setInterval(tick, TICK_MS);
    yield* Scope.addFinalizer(
      p.scope,
      Effect.sync(() => {
        updater.stop();
        clearTimeout(first);
        clearInterval(every);
      }),
    );
    return updater;
  });

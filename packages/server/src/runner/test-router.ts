import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import {
  type ColumnPlacement,
  type Machine,
  pickTestRunner,
  type RunnerCandidate,
  runnerFallsBack,
  type RunnerSuiteAnswer,
  type RunnerSuiteJob,
} from "@aftermath/contracts";
import { Effect } from "effect";
import type { RunnerLink } from "./suite-client.js";
import { sendRunnerJob } from "./suite-client.js";

/*
 * AFT-628: where a card's suite runs, as the engine asks it (`TestRunnerRouter.route`): this Mac,
 * a runner (with how to send it the job), or nowhere now. Built from the project's Test placement
 * (AFT-627) and the Machines list (what each machine last said it can run, its free test slots).
 *
 * A project may say its suite runs only on some OSes: `"aftermath": { "runner": { "os": ["darwin"] } }`
 * in its root package.json (Aftermath's own: its Electron suite needs macOS). Read from the card's
 * tree at its base (the owner's), never from what the card changed.
 */

export type TestRoute =
  | { readonly kind: "this-mac" }
  | {
      readonly kind: "runner";
      readonly machineId: string;
      readonly name: string;
      /** This Mac may run it instead when the runner cannot (`runnerFallsBack`). */
      readonly fallsBack: boolean;
      readonly send: (job: RunnerSuiteJob, bundle: string, signal: AbortSignal) => Promise<RunnerSuiteAnswer>;
    }
  | { readonly kind: "none"; readonly why: string; readonly fallsBack: boolean };

/** A runner's link as the job holds it (the `HostLink` parts). */
export interface HeldLink extends RunnerLink {
  readonly acquire: () => () => void;
  readonly settled: (ms: number) => Promise<string>;
}

/** How long a job waits for the runner's link to come online. */
export const RUNNER_LINK_WAIT_MS = 30_000;

/** The card's change a suite tests: its tree (worktree root) and base commit. */
export interface SuiteChange {
  readonly tree: string;
  readonly baseSha: string;
}

export interface TestRunnerRouter {
  readonly route: (projectId: string, projectRoot: string, change?: SuiteChange, columnDefId?: string | null) => Effect.Effect<TestRoute>;
}

/** How long the project's `osFor` command may take before its fixed `os` stands. */
export const RUNNER_OS_FOR_MS = 60_000;

const stringsOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 8) : []);

/** Runs a project's `osFor` command; its last stdout line's JSON. */
const runOsFor = (argv: ReadonlyArray<string>, cwd: string, change: SuiteChange): Promise<string> =>
  new Promise((done, failed) => {
    // `node` is the node this server runs on (Electron's, as node, in the app).
    const [cmd, ...args] = argv[0] === "node" ? [process.execPath, ...argv.slice(1)] : argv;
    execFile(
      cmd!,
      [...args, "--tree", change.tree, "--base", change.baseSha],
      { cwd, timeout: RUNNER_OS_FOR_MS, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } },
      (error, stdout) => (error ? failed(error) : done(String(stdout))),
    );
  });

/**
 * The OSes a project's suite needs; empty: any. Its root package.json's `aftermath.runner`:
 * - `os`: the fixed answer (Aftermath's own: `["darwin"]`, its Electron suite needs macOS);
 * - `osFor` (AFT-631): a command (argv; run in the project's own checkout, never the card's tree)
 *   that, given `--tree <card worktree> --base <commit>`, prints `{"os":[…]}` for that change: what
 *   its selected specs and checks need (Aftermath's: `scripts/board-e2e/needs-os.mjs`, from the
 *   platform declarations). A change of only Linux-capable work may then go to a Linux runner, and
 *   one with any Mac-only work only to a Mac. No change, no `osFor`, or a failure: `os`.
 */
export const requiredRunnerOs = async (
  root: string,
  change?: SuiteChange,
  run: (argv: ReadonlyArray<string>, cwd: string, change: SuiteChange) => Promise<string> = runOsFor,
): Promise<ReadonlyArray<string>> => {
  let runner: { os?: unknown; osFor?: unknown } | undefined;
  try {
    runner = (JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { aftermath?: { runner?: { os?: unknown; osFor?: unknown } } }).aftermath?.runner;
  } catch {
    return [];
  }
  const fixed = stringsOf(runner?.os);
  const osFor = stringsOf(runner?.osFor);
  if (change === undefined || osFor.length === 0) return fixed;
  try {
    const lines = (await run(osFor, root, change)).trim().split("\n");
    const os = stringsOf((JSON.parse(lines.at(-1) ?? "") as { os?: unknown }).os);
    return os.length > 0 ? os : fixed;
  } catch {
    return fixed;
  }
};

/** A Machines row as the runner choice sees it. */
export const runnerCandidateOf = (m: Machine): RunnerCandidate => ({
  id: m.id,
  name: m.name,
  isThisMac: m.kind === "this-mac",
  reachable: m.kind === "this-mac" || m.route !== null,
  capabilities: m.capabilities,
  freeSlots: m.capabilities?.testSlots?.free ?? null,
});

export const makeTestRunnerRouter = (deps: {
  readonly placement: (projectId: string, columnDefId?: string | null) => Effect.Effect<ColumnPlacement>;
  readonly machines: Effect.Effect<ReadonlyArray<Machine>>;
  /** The machine's link (a `HostLink`): held for the job's length, online first. */
  readonly link: (machineId: string) => Effect.Effect<HeldLink | undefined>;
  /** The OSes the suite needs (default `requiredRunnerOs`; tests give their own). */
  readonly requiredOs?: (projectRoot: string, change?: SuiteChange) => Promise<ReadonlyArray<string>>;
}): TestRunnerRouter => ({
  route: (projectId, projectRoot, change, columnDefId) =>
    Effect.gen(function* () {
      const placement = yield* deps.placement(projectId, columnDefId);
      if (placement.scope === "this-mac") return { kind: "this-mac" } as const;
      const required = yield* Effect.promise(() => (deps.requiredOs ?? requiredRunnerOs)(projectRoot, change));
      const machines = (yield* deps.machines).filter((m) => m.connected);
      const candidates = machines.map(runnerCandidateOf);
      const thisMac = candidates.find((c) => c.isThisMac);
      const fallsBack = thisMac !== undefined && runnerFallsBack(placement, thisMac, required);
      const choice = pickTestRunner(placement, candidates, required);
      if (choice.kind === "this-mac") return { kind: "this-mac" } as const;
      if (choice.kind === "none") return { kind: "none", why: choice.why, fallsBack } as const;
      const link = yield* deps.link(choice.machineId);
      if (link === undefined) return { kind: "none", why: `${choice.name}: Not connected now`, fallsBack } as const;
      return {
        kind: "runner",
        machineId: choice.machineId,
        name: choice.name,
        fallsBack,
        send: async (job: RunnerSuiteJob, bundle: string, signal: AbortSignal): Promise<RunnerSuiteAnswer> => {
          const release = link.acquire();
          try {
            const state = await link.settled(RUNNER_LINK_WAIT_MS);
            if (state !== "online") return { kind: "refused", runner: choice.name, stage: "link", message: `the link is ${state}` };
            return await sendRunnerJob(link, job, bundle, { signal });
          } finally {
            release();
          }
        },
      } as const;
    }).pipe(Effect.catchCause(() => Effect.succeed<TestRoute>({ kind: "this-mac" }))),
});

// ---------------------------------------------------------------- E2E stand-in runner

/** AFT-628 E2E: the stand-in runner's machine id. */
export const STAND_IN_RUNNER_ID = "test-stand-in-runner";

/** AFT-628 E2E: a stand-in runner as the Machines list would show a connected paired machine. */
export const standInRunnerMachine = (runner: { readonly os: string }): Machine =>
  ({
    id: STAND_IN_RUNNER_ID,
    kind: "paired",
    name: "Stand-in runner",
    route: { kind: "lan", address: "127.0.0.1", port: 0 },
    connected: true,
    capabilities: {
      os: runner.os,
      arch: process.arch,
      osVersion: null,
      cpuModel: null,
      cores: availableParallelism(),
      memTotal: totalmem(),
      testSlots: { total: 2, free: 2 },
      xcode: null,
      simulators: null,
      docker: null,
      display: runner.os === "darwin",
      node: process.versions.node,
      packageManagers: [],
      services: [],
      probedAt: new Date().toISOString(),
    },
  }) as unknown as Machine;

/** AFT-628 E2E: plain loopback HTTP to the stand-in (no Noise, nothing signed). */
export const standInRunnerLink = (port: number): HeldLink => ({
  hostName: "Stand-in runner",
  verifiedSocket: async () => ({ socket: connect(port, "127.0.0.1") }),
  signedHeaders: () => ({}),
  acquire: () => () => undefined,
  settled: async () => "online",
});

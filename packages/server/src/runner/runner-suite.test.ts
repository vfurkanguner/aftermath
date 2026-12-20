import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerSuiteJob } from "@aftermath/contracts";
import { Effect } from "effect";
import { afterEach, describe, expect } from "vite-plus/test";
import type { SuiteOutcome, SuiteSpec } from "../kanban/test-run.js";
import { gitTest } from "../test-support/git-test.js";
import { bundleFor, dropBundle, outcomeOfAnswer, type RunnerLink, sendRunnerJob } from "./suite-client.js";
import { installCommandFor, portableOutcome, RUNNER_REPORT_DIR_TOKEN, type RunnerDeps } from "./suite-host.js";
import { handleRunnerSuite } from "./suite-route.js";

/*
 * AFT-628: a card's suite on a stand-in runner host: a real HTTP server running the runner's
 * route in this process, reached over a plain socket where the board would use its proven link.
 * The repository, the bundle, the mirror and the worktree are real git; the suite is a fake that
 * writes a report.
 */

const temps: string[] = [];
const servers: Server[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

/** A repository with a base commit and a card commit on top. */
const repo = () => {
  const dir = temp("runner-repo-");
  sh(dir, "init", "--quiet", "-b", "main");
  sh(dir, "config", "user.email", "t@example.com");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, ".gitignore"), ".env\n");
  mkdirSync(join(dir, "e2e"));
  writeFileSync(join(dir, "e2e", "spec.txt"), "base\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "--quiet", "-m", "base");
  const baseSha = sh(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "e2e", "spec.txt"), "card\n");
  sh(dir, "commit", "--quiet", "-am", "card");
  return { dir, baseSha, sha: sh(dir, "rev-parse", "HEAD") };
};

const jobOf = (over: Partial<RunnerSuiteJob> & Pick<RunnerSuiteJob, "sha" | "baseSha">): RunnerSuiteJob => ({
  runId: "run1",
  projectId: "p1",
  projectName: "Shop",
  suiteDir: "e2e",
  command: "e2e run",
  timeoutMs: 60_000,
  app: null,
  sandboxed: false,
  setupCommand: "",
  worktreeFiles: [{ path: ".env", content: Buffer.from("TOKEN=1\n").toString("base64"), mode: 0o600 }],
  services: "",
  extraEnv: { E2E_PARALLEL_RUNS: "1" },
  projectEnv: {},
  idleMs: null,
  keepAllScreenshots: false,
  testInstructions: null,
  repeatTests: null,
  ...over,
});

/** The stand-in host: the runner's route on loopback, with a fake suite. */
const standIn = async (over: Partial<RunnerDeps> = {}) => {
  const seen: SuiteSpec[] = [];
  const deps: RunnerDeps = {
    root: temp("runner-root-"),
    name: "Stand-in",
    takeSlot: async () => () => undefined,
    runSuite: (spec) =>
      Effect.sync((): SuiteOutcome => {
        seen.push(spec);
        mkdirSync(join(spec.reportDir, "screenshots"), { recursive: true });
        writeFileSync(join(spec.reportDir, "report.json"), '{"ok":true}');
        writeFileSync(join(spec.reportDir, "screenshots", "a.png"), "png");
        // What the suite saw in its tree: the card's commit and the declared file.
        const spec_ = readFileSync(join(spec.cwd, "spec.txt"), "utf8");
        const env = readFileSync(join(spec.cwd, "..", ".env"), "utf8");
        return {
          kind: "failed",
          report: { passed: 1, failed: 1, seen: spec_.trim(), env: env.trim(), shot: join(spec.reportDir, "screenshots", "a.png") } as never,
        };
      }),
    ...over,
  };
  const server = createServer((req, res) => handleRunnerSuite(req, res, deps));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const link: RunnerLink = {
    hostName: "Stand-in",
    verifiedSocket: async () => ({ socket: connect(port, "127.0.0.1") }),
    signedHeaders: () => ({}),
  };
  return { deps, link, seen };
};

describe("a card's suite on a runner host", () => {
  gitTest("runs the exact commit there and brings the report back", async () => {
    const r = repo();
    const { link, seen, deps } = await standIn();
    const bundle = await bundleFor(r.dir, "run1", r.sha, r.baseSha);
    if ("error" in bundle) throw new Error(bundle.error);
    // The bundle's refs never stay in the card's repository.
    expect(sh(r.dir, "for-each-ref", "refs/aftermath")).toBe("");
    const answer = await sendRunnerJob(link, jobOf({ sha: r.sha, baseSha: r.baseSha }), bundle.path);
    await dropBundle(bundle.path);
    expect(answer.kind).toBe("ran");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.sandbox).toBeNull();
    expect(seen[0]!.extraEnv).toEqual({ E2E_PARALLEL_RUNS: "1" });
    const reportDir = join(temp("board-reports-"), "run1");
    const outcome = await outcomeOfAnswer(answer, reportDir);
    expect(outcome.kind).toBe("failed");
    const report = (outcome as { report: Record<string, unknown> }).report;
    expect(report["seen"]).toBe("card");
    expect(report["env"]).toBe("TOKEN=1");
    // The runner's paths are the board's own report folder now.
    expect(report["shot"]).toBe(join(reportDir, "screenshots", "a.png"));
    expect(readFileSync(join(reportDir, "report.json"), "utf8")).toBe('{"ok":true}');
    expect(readFileSync(join(reportDir, "screenshots", "a.png"), "utf8")).toBe("png");
    // The runner keeps its mirror, never the job's tree or report.
    expect(existsSync(join(deps.root, "work", "run1"))).toBe(false);
    expect(existsSync(join(deps.root, "reports", "run1"))).toBe(false);
    expect(existsSync(join(deps.root, "projects", "p1", "mirror.git"))).toBe(true);
  });

  gitTest("a sandboxed job runs under the runner's own sandbox policy, its tree writable", async () => {
    const r = repo();
    const { link, seen, deps } = await standIn();
    const bundle = await bundleFor(r.dir, "run1", r.sha, r.baseSha);
    if ("error" in bundle) throw new Error(bundle.error);
    await sendRunnerJob(link, jobOf({ sha: r.sha, baseSha: r.baseSha, sandboxed: true }), bundle.path);
    const policy = seen[0]!.sandbox!.policy;
    expect(policy.allowWrite).toContain(join(deps.root, "work", "run1"));
    expect(policy.denyWrite).toContain(join(deps.root, "work", "run1", ".git"));
  });

  gitTest("a runner with no free slot, or a commit it was not sent, is the harness's error", async () => {
    const r = repo();
    const busy = await standIn({ takeSlot: async () => null });
    const bundle = await bundleFor(r.dir, "run1", r.sha, r.baseSha);
    if ("error" in bundle) throw new Error(bundle.error);
    const noSlot = await sendRunnerJob(busy.link, jobOf({ sha: r.sha, baseSha: r.baseSha }), bundle.path);
    expect(noSlot).toMatchObject({ kind: "refused", stage: "slot" });
    expect(await outcomeOfAnswer(noSlot, temp("x-"))).toMatchObject({ kind: "error", harness: "runner slot" });
    const host = await standIn();
    const missing = await sendRunnerJob(host.link, jobOf({ sha: "c".repeat(40), baseSha: r.baseSha }), bundle.path);
    expect(missing).toMatchObject({ kind: "refused", stage: "fetch" });
    expect(host.seen).toHaveLength(0);
  });

  gitTest("a setup that fails stops before the suite", async () => {
    const r = repo();
    const host = await standIn({
      runCommand: () => Effect.succeed({ kind: "failed", exitCode: 3, tail: "boom", timedOut: false }),
    });
    const bundle = await bundleFor(r.dir, "run1", r.sha, r.baseSha);
    if ("error" in bundle) throw new Error(bundle.error);
    const answer = await sendRunnerJob(host.link, jobOf({ sha: r.sha, baseSha: r.baseSha, setupCommand: "make setup" }), bundle.path);
    expect(answer).toMatchObject({ kind: "refused", stage: "setup" });
    expect(host.seen).toHaveLength(0);
  });

  gitTest("a lost link is the harness's error", async () => {
    const r = repo();
    const bundle = await bundleFor(r.dir, "run1", r.sha, r.baseSha);
    if ("error" in bundle) throw new Error(bundle.error);
    const server = createServer((req) => req.socket.destroy());
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as AddressInfo).port;
    const answer = await sendRunnerJob(
      { hostName: "Gone", verifiedSocket: async () => ({ socket: connect(port, "127.0.0.1") }), signedHeaders: () => ({}) },
      jobOf({ sha: r.sha, baseSha: r.baseSha }),
      bundle.path,
    );
    expect(answer).toMatchObject({ kind: "refused", stage: "link", runner: "Gone" });
    const silent = createServer(() => undefined);
    servers.push(silent);
    await new Promise<void>((done) => silent.listen(0, "127.0.0.1", done));
    const silentPort = (silent.address() as AddressInfo).port;
    const quiet = await sendRunnerJob(
      { hostName: "Quiet", verifiedSocket: async () => ({ socket: connect(silentPort, "127.0.0.1") }), signedHeaders: () => ({}) },
      jobOf({ sha: r.sha, baseSha: r.baseSha }),
      bundle.path,
      { silentMs: 300 },
    );
    expect(quiet).toMatchObject({ kind: "refused", stage: "link" });
  });
});

describe("runner pieces", () => {
  gitTest("install commands come from the lockfile, frozen", () => {
    expect(installCommandFor("pnpm", "pnpm-lock.yaml", false)).toBe("pnpm install --frozen-lockfile");
    expect(installCommandFor("npm", "package-lock.json", true)).toBe("npm ci --ignore-scripts");
    expect(installCommandFor("npm", null, false)).toBeNull();
  });
  gitTest("the outcome leaves the runner without its paths", () => {
    const out = portableOutcome({ kind: "error", message: "see /r/run1/report.html" }, "/r/run1");
    expect(out).toEqual({ kind: "error", message: `see ${RUNNER_REPORT_DIR_TOKEN}/report.html` });
  });
});

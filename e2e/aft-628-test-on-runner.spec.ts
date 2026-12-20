// AFT-628: a card's Test stage runs on a runner machine and reports back to its board.
//
// How this can fail (written before the code):
// - a project whose Test column is placed on another machine still runs its suite on this Mac;
// - the runner gets something other than the card's exact commit (or no bundle at all);
// - the runner's verdict and report never reach the card (it stays in Test, or shows this Mac's);
// - a runner that cannot prepare the tree fails the card (a round spent) instead of a harness error;
// - the default placement sends anything anywhere.
//
// The second host is a stand-in (as CI allows): a loopback HTTP server in this spec speaking the
// runner's wire (`POST /runner/suite`: the job's JSON line, then a git bundle; NDJSON back). It
// takes the bundle into its own bare repo with real git and checks the commit is there. The app
// reaches it through `AFTERMATH_TEST_RUNNER_PORT` (no paired link). The runner's own side (its
// tree, install, setup, services, sandbox, slots) is covered with real git and the real suite
// runner in packages/server/src/runner/*.test.ts.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { detailOf, disposeP13, newP13Tracker, p13, type P13Env, setupP13E2e, TEST_RUN_MS, waitColumn } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };

const servers: Server[] = [];
const temps: string[] = [];
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
  for (const s of servers.splice(0)) await new Promise<void>((resolve) => s.close(() => resolve()));
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});
test.afterAll(() => writeReport());

type Job = { runId: string; sha: string; baseSha: string; command: string; projectName: string };
type Seen = { job: Job; hadCommit: boolean };

/** The stand-in runner: answers each job with `answer(job)` once it has taken its bundle into a bare repo. */
async function standInRunner(answer: (job: Job) => Record<string, unknown>): Promise<{ port: number; seen: Seen[] }> {
  const root = mkdtempSync(join(tmpdir(), "aft628-runner-"));
  temps.push(root);
  const mirror = join(root, "mirror.git");
  execFileSync("git", ["init", "--bare", "--quiet", mirror]);
  const seen: Seen[] = [];
  const read = (req: IncomingMessage) =>
    new Promise<Buffer>((resolve) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => resolve(Buffer.concat(parts)));
    });
  const server = createServer((req, res) => {
    void (async () => {
      if (req.method !== "POST" || req.url !== "/runner/suite") return void res.writeHead(404).end();
      const body = await read(req);
      const nl = body.indexOf(0x0a);
      const job = JSON.parse(body.subarray(0, nl).toString("utf8")) as Job;
      const bundle = join(root, `${job.runId}.bundle`);
      writeFileSync(bundle, body.subarray(nl + 1));
      let hadCommit = false;
      try {
        execFileSync("git", ["-C", mirror, "fetch", "--quiet", bundle, "+refs/aftermath/runner/*:refs/aftermath/runner/*"]);
        execFileSync("git", ["-C", mirror, "cat-file", "-e", `${job.sha}^{commit}`]);
        execFileSync("git", ["-C", mirror, "cat-file", "-e", `${job.baseSha}^{commit}`]);
        hadCommit = true;
      } catch {
        hadCommit = false;
      }
      seen.push({ job, hadCommit });
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(`${JSON.stringify({ _: "beat" })}\n`);
      res.end(`${JSON.stringify({ _: "answer", runner: "Stand-in runner", ...answer(job) })}\n`);
    })();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, seen };
}

const placeTest = async (e: P13Env, placement: Record<string, unknown>) => {
  const exit = await rawRpc(e.page, "SetProjectPlacement", { projectId: e.projectId, column: "test", placement: { machineIds: [], os: [], needs: [], ...placement } });
  expect(exit.ok, `SetProjectPlacement ${JSON.stringify(exit)}`).toBe(true);
};

const activityOf = (e: P13Env, cardId: string): string[] => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"), { readOnly: true });
  try {
    return (db.prepare("SELECT text FROM card_activity WHERE card_id = ? ORDER BY at, rowid").all(cardId) as Array<{ text: string }>).map((r) => r.text);
  } finally {
    db.close();
  }
};

/** A suite that fails on this Mac: only the runner's verdict can bring the card to Done. */
const FAILS_HERE = "echo 'this Mac must not run this suite' >&2; exit 1";

test("aft-628-a-card-s-test-run-placed-on-a-runner-runs-there-and-reports-back", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const runner = await standInRunner(() => ({
    kind: "ran",
    outcome: { kind: "passed", report: { passed: 4, failed: 0, durationMs: 12, failures: [] } },
    files: [{ path: "report.json", content: Buffer.from("{}").toString("base64") }],
  }));
  const e = await setupP13E2e(tr, { AFTERMATH_TEST_RUNNER_PORT: String(runner.port), AFTERMATH_TEST_RUNNER_OS: "darwin" });
  const settings = await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, e2eCommand: FAILS_HERE, testTurn: "never" });
  expect(settings.ok, `SetTestSettings ${JSON.stringify(settings)}`).toBe(true);

  // The default (this Mac only) sends nothing anywhere: the suite fails here.
  const local = await rpcCard(e.page, e.projectId, "aft628 default stays here");
  await rpcMove(e.page, local.id, "test", 0);
  await expect.poll(async () => (await detailOf(e, local.id)).card.badge, { timeout: TEST_RUN_MS, ...POLL }).not.toBeNull();
  expect(runner.seen).toEqual([]);
  // Parked, so none of its later runs (its fix, its catch-up) meets the placement below.
  await rpcMove(e.page, local.id, "backlog", 0, true);
  await waitColumn(e.page, "aft628 default stays here", "backlog", TEST_RUN_MS);

  // Test placed on any machine that qualifies: the stand-in (free slots) runs it.
  await placeTest(e, { scope: "any" });
  const title = "aft628 runs on the runner";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, title, "done", TEST_RUN_MS);
  const d = await detailOf(e, c.id);
  expect(d.card.badge).toBeNull();
  expect(d.testReport).toMatchObject({ passed: 4, failed: 0 });
  // The runner got the card's exact commit, with its base, in the bundle (every job it was sent).
  expect(runner.seen.length).toBeGreaterThanOrEqual(1);
  for (const s of runner.seen) {
    expect(s.hadCommit).toBe(true);
    expect(s.job.command).toBe(FAILS_HERE);
  }
  expect(activityOf(e, c.id)).toContain("Test (e2e): runs on Stand-in runner");
  await screenshot(e.page, "aft-628-a-card-s-test-run-placed-on-a-runner-runs-there-and-reports-back", "done");
  evidence("aft-628-a-card-s-test-run-placed-on-a-runner-runs-there-and-reports-back", { job: runner.seen[0]!.job.runId });
});

test("aft-628-a-runner-that-cannot-prepare-the-tree-is-a-harness-error-not-a-round", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const runner = await standInRunner(() => ({ kind: "refused", stage: "install", message: "pnpm: command not found" }));
  // A Linux runner, and the column needs Linux: this Mac may not run it, so nothing falls back.
  const e = await setupP13E2e(tr, { AFTERMATH_TEST_RUNNER_PORT: String(runner.port), AFTERMATH_TEST_RUNNER_OS: "linux" });
  const settings = await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, e2eCommand: FAILS_HERE, testTurn: "never" });
  expect(settings.ok).toBe(true);
  await placeTest(e, { scope: "any", os: ["linux"] });
  const title = "aft628 runner cannot install";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "test", 0);
  await expect.poll(async () => (await detailOf(e, c.id)).card.badge, { timeout: TEST_RUN_MS, ...POLL }).toBe("harness-error");
  const d = await detailOf(e, c.id);
  expect(d.lastError ?? "").toContain("Test on Stand-in runner: the runner could not install the dependencies");
  expect(runner.seen).toHaveLength(1);
  // The harness's, not the card's: it never ran here (this Mac's suite would have failed it).
  expect(d.card.badge).not.toBe("tests-failed");
  await screenshot(e.page, "aft-628-a-runner-that-cannot-prepare-the-tree-is-a-harness-error-not-a-round", "harness-error");
  evidence("aft-628-a-runner-that-cannot-prepare-the-tree-is-a-harness-error-not-a-round", { lastError: d.lastError });
});

/** The fixture's own suite, passing here with 3 tests (as aft-610's spec runs it). */
const PASSES_HERE = "node tools/playwright-shaped.mjs no-report";

test("aft-628-a-runner-that-cannot-prepare-the-tree-falls-back-to-this-mac-when-it-qualifies", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const runner = await standInRunner(() => ({ kind: "refused", stage: "install", message: "pnpm: command not found" }));
  // A macOS runner, any machine may run Test: this Mac qualifies too, so the run comes back here.
  const e = await setupP13E2e(tr, { AFTERMATH_TEST_RUNNER_PORT: String(runner.port), AFTERMATH_TEST_RUNNER_OS: "darwin" });
  const settings = await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, e2eCommand: PASSES_HERE, testTurn: "never" });
  expect(settings.ok, `SetTestSettings ${JSON.stringify(settings)}`).toBe(true);
  await placeTest(e, { scope: "any" });
  const title = "aft628 falls back here";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "test", 0);
  // The runner was asked first, could not install, and this Mac's own suite then passed it.
  await waitColumn(e.page, title, "done", TEST_RUN_MS);
  const d = await detailOf(e, c.id);
  expect(d.card.badge).toBeNull();
  expect(d.testReport).toMatchObject({ passed: 3, failed: 0 });
  expect(runner.seen).toHaveLength(1);
  expect(runner.seen[0]!.hadCommit).toBe(true);
  const activity = activityOf(e, c.id);
  expect(activity).toContain("Test (e2e): runs on Stand-in runner");
  expect(activity).toContain(
    "Test (e2e): the runner could not install the dependencies (Stand-in runner); runs on this Mac instead",
  );
  await screenshot(e.page, "aft-628-a-runner-that-cannot-prepare-the-tree-falls-back-to-this-mac-when-it-qualifies", "done");
  evidence("aft-628-a-runner-that-cannot-prepare-the-tree-falls-back-to-this-mac-when-it-qualifies", { activity });
});

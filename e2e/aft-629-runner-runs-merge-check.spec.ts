// AFT-629 The app as a runner machine: another Mac's merge check runs here, in this app's own
// check sandbox, on the exact commit it was sent; only the outcome goes back.
//
// How this can fail (written before the code):
// - the runner cannot build its check sandbox for its tree (a linked worktree, or a tree inside the
//   data dir that the sandbox denies reading): every check answers "unavailable";
// - the runner checks out the wrong commit (an older one it holds, not the one asked for);
// - a later commit sent as a thin bundle (against the commits the runner says it holds) is not taken;
// - a failing check comes back as anything but `failed` with its exit code and its output;
// - a request with a folder outside the tree is run instead of refused;
// - the runner keeps its cache inside the data dir.
// The asking side (the merge queue: pass, fail, held while main is red, link lost) is covered by
// packages/server/src/kanban/merge-runner.test.ts and machines/runner-checks.test.ts.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { rawRpc } from "./helpers/observe";
import { disposeP13, newP13Tracker, p13, setupP13 } from "./helpers/phase13";

const { record, writeReport, screenshot } = p13;
const tr = newP13Tracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] })
    .toString()
    .trim();

/** A commit of `a.txt` holding `text`: its sha. */
const commitText = (repo: string, text: string): string => {
  writeFileSync(join(repo, "a.txt"), `${text}\n`);
  git(repo, "add", "a.txt");
  git(repo, "commit", "-q", "-m", text);
  return git(repo, "rev-parse", "HEAD");
};

/** HEAD of `repo` as a git bundle (base64), less `haves`. */
const bundleOf = (repo: string, haves: readonly string[]): string => {
  const file = join(repo, "..", `b-${Date.now()}.bundle`);
  git(repo, "bundle", "create", file, "HEAD", ...haves.map((h) => `^${h}`));
  const base64 = readFileSync(file).toString("base64");
  rmSync(file, { force: true });
  return base64;
};

const REPO_KEY = "e2e0629runnerkey";

const ask = (page: Parameters<typeof rawRpc>[0], over: Record<string, unknown>) =>
  rawRpc(page, "RunMergeCheck", {
    repoKey: REPO_KEY,
    bundle: null,
    dir: "",
    env: {},
    packageManager: "pnpm",
    timeoutMs: 60_000,
    ...over,
  });

const TITLE = "runner-runs-a-sent-merge-check-in-its-sandbox-on-that-commit";

test(TITLE, async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr);
  const work = mkdtempSync(join(tmpdir(), "aftermath-e2e-629-"));
  try {
    const repo = join(work, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    const first = commitText(repo, "one");

    // The runner holds nothing yet: it asks for the commit, naming none it has.
    const missing = await ask(e.page, { sha: first, command: "grep -qx one a.txt" });
    expect(missing).toEqual({ ok: true, value: { kind: "missing", haves: [] } });

    // Sent as a bundle: the check runs on that commit, in the runner's real check sandbox.
    const passed = await ask(e.page, { sha: first, bundle: bundleOf(repo, []), command: "grep -qx one a.txt" });
    expect(passed).toEqual({ ok: true, value: { kind: "passed", skipsText: "" } });

    // Its cache sits beside the data dir, never inside it (the sandbox denies reading the data dir).
    expect(existsSync(join(`${e.dataDir}-runner`, "merge", REPO_KEY))).toBe(true);
    expect(existsSync(join(e.dataDir, "runner"))).toBe(false);

    // A failing check comes back failed, with its exit code and output (the queue's failure note).
    const failed = await ask(e.page, { sha: first, command: 'echo "src/a.ts(1,1): error TS2322: nope"; exit 3' });
    expect(failed.ok).toBe(true);
    expect((failed as { value: unknown }).value).toMatchObject({ kind: "failed", exitCode: 3, timedOut: false });
    expect((failed as { value: { tail: string } }).value.tail).toContain("error TS2322: nope");

    // A later commit: the runner names what it holds; a thin bundle against that is taken, and the
    // check sees the new commit's tree, not the one it held before.
    const second = commitText(repo, "two");
    const again = await ask(e.page, { sha: second, command: "grep -qx two a.txt" });
    expect(again).toEqual({ ok: true, value: { kind: "missing", haves: [first] } });
    const thin = await ask(e.page, { sha: second, bundle: bundleOf(repo, [first]), command: "grep -qx two a.txt" });
    expect(thin).toEqual({ ok: true, value: { kind: "passed", skipsText: "" } });
    const old = await ask(e.page, { sha: second, command: "grep -qx one a.txt" });
    expect((old as { value: { kind: string } }).value.kind).toBe("failed");

    // A folder outside the tree is refused, never run.
    const outside = await ask(e.page, { sha: second, dir: "../..", command: "true" });
    expect(outside).toEqual({ ok: true, value: { kind: "unavailable", detail: "the request is malformed" } });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

import { execFile } from "node:child_process";
import { lstat, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { RUNNER_FILE_MAX_BYTES, type RunnerStage, type RunnerSuiteAnswer, type RunnerWorktreeFile } from "@aftermath/contracts";
import { Effect } from "effect";
import type { SuiteOutcome, SuiteSpec } from "../kanban/test-run.js";
import { worktreeFileInvalid } from "../kanban/worktree-env.js";
import { bundleFor, dropBundle, outcomeOfAnswer } from "./suite-client.js";
import type { TestRoute } from "./test-router.js";

/*
 * AFT-628: the engine's side of a suite on a runner. The card's tree as it is now (its commits
 * and whatever its test turn left uncommitted, untracked files included, never an ignored one) is
 * one commit (`snapshotCommit`, made with a temporary index: the worktree and its index are not
 * touched), sent with its base in a bundle; the project's declared worktree files are read from
 * its checkout (AFT-596) and sent beside it. The answer comes back as the run's own outcome, its
 * report in the run's report folder.
 */

/** At most this many declared files are sent (a folder counts each file in it). */
const WORKTREE_FILES_MAX = 2_000;
const WORKTREE_FILES_BYTES_MAX = 64 * 1024 * 1024;

const git = (cwd: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) => {
    execFile("git", ["-C", cwd, ...args], { timeout: 5 * 60_000, maxBuffer: 16 * 1024 * 1024, env }, (error, stdout, stderr) =>
      resolve({ ok: error === null, out: error === null ? stdout.trim() : `${stderr}`.trim() }),
    );
  });

/** The worktree's tree now as a commit on top of HEAD (HEAD itself when nothing changed). */
export const snapshotCommit = async (worktree: string): Promise<{ sha: string } | { error: string }> => {
  const head = await git(worktree, ["rev-parse", "HEAD"]);
  if (!head.ok) return { error: head.out };
  const dir = await mkdtemp(join(tmpdir(), "aftermath-snapshot-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
    for (const args of [["read-tree", "HEAD"], ["add", "-A"]]) {
      const r = await git(worktree, args, env);
      if (!r.ok) return { error: r.out };
    }
    const tree = await git(worktree, ["write-tree"], env);
    if (!tree.ok) return { error: tree.out };
    const headTree = await git(worktree, ["rev-parse", "HEAD^{tree}"]);
    if (headTree.ok && headTree.out === tree.out) return { sha: head.out };
    const commit = await git(worktree, ["commit-tree", tree.out, "-p", head.out, "-m", "Aftermath runner snapshot"], {
      ...env,
      GIT_AUTHOR_NAME: "Aftermath",
      GIT_AUTHOR_EMAIL: "runner@aftermath.invalid",
      GIT_COMMITTER_NAME: "Aftermath",
      GIT_COMMITTER_EMAIL: "runner@aftermath.invalid",
    });
    return commit.ok ? { sha: commit.out } : { error: commit.out };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** The declared worktree files (AFT-596) from the project's checkout, folders walked, capped. */
export const readWorktreeFiles = async (root: string, declared: ReadonlyArray<string>): Promise<RunnerWorktreeFile[]> => {
  const out: RunnerWorktreeFile[] = [];
  let bytes = 0;
  const add = async (path: string): Promise<void> => {
    if (out.length >= WORKTREE_FILES_MAX) return;
    let st;
    try {
      st = await lstat(path);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      for (const e of await readdir(path).catch(() => [] as string[])) await add(join(path, e));
      return;
    }
    if (!st.isFile() || st.size > RUNNER_FILE_MAX_BYTES || bytes + st.size > WORKTREE_FILES_BYTES_MAX) return;
    bytes += st.size;
    out.push({ path: relative(root, path).split(sep).join("/"), content: (await readFile(path)).toString("base64"), mode: st.mode & 0o777 });
  };
  for (const d of declared) if (worktreeFileInvalid(d) === null) await add(join(root, d));
  return out;
};

export interface RemoteSuiteSpec {
  readonly route: Extract<TestRoute, { kind: "runner" }>;
  /** The card's worktree (its repository) and the suite's folder in it. */
  readonly worktree: string;
  readonly runId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly baseSha: string;
  /** The project's checkout, where its declared worktree files are read. */
  readonly projectRoot: string;
  readonly worktreeFiles: ReadonlyArray<string>;
  readonly services: string;
  readonly setupCommand: string;
  /** The suite as this Mac would run it (its cwd inside `worktree`). */
  readonly spec: SuiteSpec;
}

/** What a runner run came to: its outcome, and the stage it stopped at when it did not run. */
export interface RemoteSuiteResult {
  readonly outcome: SuiteOutcome;
  readonly refused: RunnerStage | null;
}

/** Runs the suite on the route's runner. Never fails; an interrupt aborts the job there. */
export const runSuiteRemotely = (p: RemoteSuiteSpec): Effect.Effect<RemoteSuiteResult> =>
  Effect.callback<RemoteSuiteResult>((resume, signal) => {
    const refusedResult = async (stage: RunnerStage, message: string): Promise<RemoteSuiteResult> => ({
      outcome: await outcomeOfAnswer({ kind: "refused", runner: p.route.name, stage, message }, p.spec.reportDir),
      refused: stage,
    });
    void (async (): Promise<RemoteSuiteResult> => {
      const snap = await snapshotCommit(p.worktree);
      if ("error" in snap) return refusedResult("fetch", `the card's tree could not be read: ${snap.error}`);
      const bundle = await bundleFor(p.worktree, p.runId, snap.sha, p.baseSha);
      if ("error" in bundle) return refusedResult("fetch", `the card's commit could not be bundled: ${bundle.error}`);
      try {
        const suiteDir = relative(p.worktree, p.spec.cwd).split(sep).join("/");
        const answer: RunnerSuiteAnswer = await p.route.send(
          {
            runId: p.runId,
            projectId: p.projectId,
            projectName: p.projectName,
            sha: snap.sha,
            baseSha: p.baseSha,
            suiteDir: suiteDir === "." ? "" : suiteDir,
            command: p.spec.command,
            timeoutMs: p.spec.timeoutMs,
            app: p.spec.app,
            sandboxed: p.spec.sandbox !== null,
            setupCommand: p.setupCommand,
            worktreeFiles: await readWorktreeFiles(p.projectRoot, p.worktreeFiles),
            services: p.services,
            extraEnv: p.spec.extraEnv ?? {},
            projectEnv: p.spec.projectEnv ?? {},
            idleMs: p.spec.idleMs ?? null,
            keepAllScreenshots: p.spec.keepScreenshots !== undefined,
            testInstructions: p.spec.testInstructions ?? null,
            repeatTests: p.spec.repeatTests ?? null,
          },
          bundle.path,
          signal,
        );
        return { outcome: await outcomeOfAnswer(answer, p.spec.reportDir), refused: answer.kind === "refused" ? answer.stage : null };
      } finally {
        await dropBundle(bundle.path);
      }
    })().then(
      (r) => resume(Effect.succeed(r)),
      (e: unknown) => resume(Effect.promise(() => refusedResult("link", e instanceof Error ? e.message : String(e)))),
    );
  });

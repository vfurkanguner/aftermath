import { spawn } from "node:child_process";
import { Effect } from "effect";
import type { BugProof } from "@aftermath/contracts";
import { type AlreadyOnMainFacts, type BugTestOnMain, shortSha, TEST_OUTPUT_TAIL } from "../kanban/already-on-main.js";
import { countsAsDirty } from "./card-sync.js";
import { readHeads } from "./sync.js";
import { harnessGit } from "./worktree.js";

/*
 * Harness 2026-12-14: the git facts of "already on main" (`kanban/already-on-main.ts` decides).
 * Read only. Main is the project checkout's branch the card was made from (`baseRef`), as the
 * update from main reads it; a checkout on another branch, a detached one, or any git failure
 * answers null (nothing is decided).
 */

const FULL_SHA = /^[0-9a-f]{40}$/;
const sha = (s: string): string | null => (FULL_SHA.test(s.trim()) ? s.trim() : null);

/** Main's commit and tree, then the branch's net change against it. `named`: shas to look up on main. */
export const readAlreadyOnMain = (input: {
  readonly root: string;
  readonly worktreePath: string;
  readonly baseRef: string | null;
  readonly named: ReadonlyArray<string>;
}): Effect.Effect<AlreadyOnMainFacts | null> =>
  Effect.gen(function* () {
    const git = yield* harnessGit(input.root);
    const dir = yield* git.cardDir(input.worktreePath);
    const checkout = yield* readHeads(git.realRoot);
    if (!checkout.ref.startsWith("refs/heads/")) return null;
    const main = checkout.ref.slice("refs/heads/".length);
    if (input.baseRef !== null && input.baseRef !== main) return null;
    const mainSha = sha(checkout.head);
    const head = sha((yield* readHeads(dir)).head);
    if (mainSha === null || head === null) return null;
    const ro = { readOnly: true } as const;
    const treeOf = (commit: string) => git.run(git.realRoot, ["rev-parse", "--verify", "-q", `${commit}^{tree}`], ro).pipe(Effect.map(sha));
    const mainTree = yield* treeOf(mainSha);
    const headTree = yield* treeOf(head);
    if (mainTree === null || headTree === null) return null;
    // Uncommitted work (the harness's own files aside) is work main does not hold.
    const status = yield* git.records(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
    const dirty = status.some(countsAsDirty);
    // What a merge of the branch into main would write: main's own tree means nothing to add.
    const merged = yield* git.exec(git.realRoot, ["merge-tree", "--write-tree", mainSha, head]);
    const mergedTree = merged.code === 0 ? sha(merged.stdout.split("\n")[0] ?? "") : null;
    const netEmpty = !dirty && mergedTree !== null && mergedTree === mainTree;
    const own = yield* git.run(git.realRoot, ["rev-list", "--count", "--no-merges", head, `^${mainSha}`], ro);
    const ownCommits = Number.parseInt(own.trim(), 10);
    const commits: string[] = [];
    for (const word of input.named) {
      const full = yield* git
        .run(git.realRoot, ["rev-parse", "--verify", "-q", `${word}^{commit}`], ro)
        .pipe(Effect.map(sha), Effect.catch(() => Effect.succeed(null)));
      if (full === null || commits.includes(shortSha(full))) continue;
      if ((yield* git.test(git.realRoot, ["merge-base", "--is-ancestor", full, mainSha])).ok) commits.push(shortSha(full));
    }
    return {
      main,
      mainSha,
      netEmpty,
      ownCommits: Number.isFinite(ownCommits) ? ownCommits : 0,
      treeIsMain: !dirty && headTree === mainTree,
      commits,
    };
  }).pipe(Effect.catch(() => Effect.succeed(null)));

/** How long the regression test may run on main's code. */
export const BUG_TEST_ON_MAIN_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_MAX = 64 * 1024;

/**
 * The card's recorded regression test on main: its file must be in main's tree, then its command
 * runs in the card's worktree, which holds exactly main's tree (`treeIsMain`), so it runs main's
 * code. Never fails.
 */
export const checkBugTestOnMain = (input: {
  readonly root: string;
  readonly worktreePath: string;
  readonly facts: AlreadyOnMainFacts;
  readonly proof: BugProof;
  readonly timeoutMs?: number;
}): Effect.Effect<BugTestOnMain> =>
  Effect.gen(function* () {
    const git = yield* harnessGit(input.root);
    const dir = yield* git.cardDir(input.worktreePath);
    const file = input.proof.testFile.replace(/^\.\//, "");
    if (file === "" || file.startsWith("/") || file.split("/").includes("..")) {
      return { kind: "unchecked", why: "the recorded test file is not a path inside the repository" } as const;
    }
    // `cat-file -e` exits 128 for a path the tree lacks: any non-zero exit is "not on main".
    const onMain = yield* git.exec(git.realRoot, ["cat-file", "-e", `${input.facts.mainSha}:${file}`]);
    if (onMain.code !== 0) return { kind: "missing" } as const;
    if (!input.facts.treeIsMain) {
      return { kind: "unchecked", why: `the card's worktree does not hold exactly ${input.facts.main}'s code` } as const;
    }
    return yield* runCommand(dir, input.proof.command, input.timeoutMs ?? BUG_TEST_ON_MAIN_TIMEOUT_MS);
  }).pipe(Effect.catch(() => Effect.succeed({ kind: "unchecked", why: "git could not be read" } as const)));

const runCommand = (cwd: string, command: string, timeoutMs: number): Effect.Effect<BugTestOnMain> =>
  Effect.callback<BugTestOnMain>((resume, signal) => {
    let out = "";
    const child = spawn(command, { cwd, shell: true, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1" } });
    const kill = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    signal.addEventListener("abort", kill, { once: true });
    const take = (chunk: Buffer) => {
      out = (out + chunk.toString("utf8")).slice(-OUTPUT_MAX);
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    const tail = () => out.trim().slice(-TEST_OUTPUT_TAIL);
    child.on("error", (e) => {
      clearTimeout(timer);
      resume(Effect.succeed({ kind: "unchecked", why: `the command could not start: ${e.message}` }));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return resume(Effect.succeed({ kind: "unchecked", why: `the command ran past ${Math.round(timeoutMs / 1000)} s` }));
      resume(Effect.succeed(code === 0 ? { kind: "passed" } : { kind: "failed", detail: tail() || `exit code ${code}` }));
    });
  });

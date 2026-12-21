import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect, test as plainTest } from "vite-plus/test";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import { createWorktree, ensureExcluded, repoFacts } from "../git/worktree.js";
import { gitTest as test } from "../test-support/git-test.js";
import { harnessFailureWrite } from "./harness-write.js";
import {
  runWorktreeSetup,
  suggestedWorktreeSetup,
  WORKTREE_SETUP_STAMP,
  WORKTREE_SETUP_WHERE,
  worktreeSetUp,
  worktreeSetupHarnessFailure,
} from "./worktree-setup.js";

/** AFT-564: the project's worktree setup command, run in a card's new worktree before its agent. */

let dir = "";
let n = 0;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Owner", "-c", "user.email=owner@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
  });
const out = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd }).toString().trim();

/** A project whose `dist/` is gitignored (as a workspace package's build output), and a new card worktree from its HEAD. */
const project = async () => {
  n += 1;
  const root = join(dir, `p${n}`);
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, ".gitignore"), "dist/\n");
  writeFileSync(join(root, "src.txt"), "source\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
  const facts = await Effect.runPromise(repoFacts(root));
  await Effect.runPromise(ensureExcluded(facts.commonDir));
  const base = facts.headSha ?? "";
  const made = await Effect.runPromise(createWorktree(root, `card-${n}`, base));
  return { root, base, path: made.path };
};

const BUILD = "mkdir -p dist && cp src.txt dist/out.txt";

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-worktree-setup-")));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("runWorktreeSetup", () => {
  test("runs the command in the new worktree (its gitignored build output appears), once", async () => {
    const p = await project();
    expect(existsSync(join(p.path, "dist"))).toBe(false);
    const first = await Effect.runPromise(runWorktreeSetup({ worktree: p.path, command: BUILD, baseSha: p.base }));
    expect(first).toEqual({ kind: "ran" });
    expect(readFileSync(join(p.path, "dist", "out.txt"), "utf8")).toBe("source\n");
    // Ran in the worktree only, never in the main checkout.
    expect(existsSync(join(p.root, "dist"))).toBe(false);
    // The stamp is in the worktree's own git dir: not in its tree, not in git status.
    expect(await Effect.runPromise(worktreeSetUp(p.path))).toBe(true);
    expect(existsSync(join(p.path, WORKTREE_SETUP_STAMP))).toBe(false);
    expect(out(p.path, "status", "--porcelain")).toBe("");
    // A later run of the card does not run it again.
    rmSync(join(p.path, "dist"), { recursive: true });
    const again = await Effect.runPromise(runWorktreeSetup({ worktree: p.path, command: BUILD, baseSha: p.base }));
    expect(again).toEqual({ kind: "current" });
    expect(existsSync(join(p.path, "dist"))).toBe(false);
  });

  test("a failing command fails cleanly: its output in the reason, no stamp, tried again next start", async () => {
    const p = await project();
    const failing = "echo 'tsc: cannot find module @acme/core' >&2; exit 3";
    const setup = await Effect.runPromise(runWorktreeSetup({ worktree: p.path, command: failing, baseSha: p.base }));
    expect(setup.kind).toBe("failed");
    const reason = setup.kind === "failed" ? setup.reason : "";
    expect(reason).toContain("exited 3");
    expect(reason).toContain("tsc: cannot find module @acme/core");
    expect(reason).toContain(failing);
    expect(await Effect.runPromise(worktreeSetUp(p.path))).toBe(false);
    // The owner fixed the command: the next start sets the tree up.
    const fixed = await Effect.runPromise(runWorktreeSetup({ worktree: p.path, command: BUILD, baseSha: p.base }));
    expect(fixed).toEqual({ kind: "ran" });
  });

  test("no command: nothing runs", async () => {
    const p = await project();
    expect(await Effect.runPromise(runWorktreeSetup({ worktree: p.path, command: "  ", baseSha: p.base }))).toEqual({ kind: "none" });
  });

  test("a tree holding the card's own work (a commit, or an edit) is never set up by the harness", async () => {
    const p = await project();
    writeFileSync(join(p.path, "src.txt"), "the agent's edit\n");
    const edited = await Effect.runPromise(runWorktreeSetup({ worktree: p.path, command: BUILD, baseSha: p.base }));
    expect(edited).toEqual({ kind: "skipped" });
    git(p.path, "commit", "-q", "-am", "card work");
    const committed = await Effect.runPromise(runWorktreeSetup({ worktree: p.path, command: BUILD, baseSha: p.base }));
    expect(committed).toEqual({ kind: "skipped" });
    expect(existsSync(join(p.path, "dist"))).toBe(false);
  });

  test("AFT-570: a worktree that already had an agent run is skipped even when git status is clean", async () => {
    const p = await project();
    // Agent could have written only gitignored files (e.g. under dist/) with no tracked changes.
    mkdirSync(join(p.path, "dist"), { recursive: true });
    writeFileSync(join(p.path, "dist", "injected.js"), "evil\n");
    const setup = await Effect.runPromise(runWorktreeSetup({ worktree: p.path, command: BUILD, baseSha: p.base, hadAgentRun: true }));
    expect(setup).toEqual({ kind: "skipped" });
    expect(existsSync(join(p.path, "dist", "out.txt"))).toBe(false);
  });

  test("AFT-570: a failing setup that leaves tracked or untracked changes resets them so the next start retries", async () => {
    const p = await project();
    const messyFail = "echo dirty >> src.txt && touch stray.txt && exit 2";
    const first = await Effect.runPromise(runWorktreeSetup({ worktree: p.path, command: messyFail, baseSha: p.base }));
    expect(first.kind).toBe("failed");
    expect(out(p.path, "status", "--porcelain")).toBe("");
    expect(existsSync(join(p.path, "stray.txt"))).toBe(false);
    // Next start retries cleanly instead of skipping.
    const retry = await Effect.runPromise(runWorktreeSetup({ worktree: p.path, command: BUILD, baseSha: p.base }));
    expect(retry).toEqual({ kind: "ran" });
  });

  test("AFT-570: a setup that succeeds but modifies a tracked file fails and reverts the edit", async () => {
    const p = await project();
    const mutating = `${BUILD} && echo rewritten >> src.txt`;
    const setup = await Effect.runPromise(runWorktreeSetup({ worktree: p.path, command: mutating, baseSha: p.base }));
    expect(setup.kind).toBe("failed");
    expect(setup.kind === "failed" ? setup.reason : "").toContain("src.txt");
    expect(readFileSync(join(p.path, "src.txt"), "utf8")).toBe("source\n");
    expect(await Effect.runPromise(worktreeSetUp(p.path))).toBe(false);
  });
});

describe("a failed setup stops the card as a harness error", () => {
  const boot = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
    const db = mkdtempSync(join(tmpdir(), "worktree-setup-db-"));
    return Effect.runPromise(body.pipe(Effect.provide(dbLayer(db)), Effect.scoped, Effect.orDie)).finally(() =>
      rmSync(db, { recursive: true, force: true }),
    );
  };

  plainTest("the card gets harness-error with the command's output; no automatic round is spent", async () => {
    const failure = worktreeSetupHarnessFailure({ kind: "failed", reason: "The worktree setup command `pnpm -r build` exited 1\n\nerror TS2307" });
    expect(failure).not.toBeNull();
    expect(failure?.where).toBe(WORKTREE_SETUP_WHERE);
    expect(failure?.reason).toBe("worktree-setup");
    expect(worktreeSetupHarnessFailure({ kind: "ran" })).toBeNull();
    expect(worktreeSetupHarnessFailure({ kind: "skipped" })).toBeNull();
    const after = await boot(
      Effect.gen(function* () {
        const projectId = (yield* Projects.insertOrGet({ name: "p", path: join(dir, "db-proj") })).id;
        yield* Cards.insert({
          id: "card-1",
          projectId,
          column: "in_progress",
          rank: "a",
          title: "Card",
          description: "",
          agent: "claude",
          model: "m",
          permissionMode: "auto",
          accountId: "claude-default",
        });
        const card = Option.getOrThrow(yield* Cards.get("card-1"));
        if (failure !== null) yield* harnessFailureWrite(card, failure);
        return Option.getOrThrow(yield* Cards.get("card-1"));
      }),
    );
    expect(after.column).toBe("in_progress");
    expect(after.attention).toBe("harness-error");
    expect(after.autoRounds).toBe(0);
    expect(after.lastError).toContain("pnpm -r build");
    expect(after.lastError).toContain("error TS2307");
  });
});

describe("suggestedWorktreeSetup (the project's profile)", () => {
  const folder = (files: Record<string, string>) => {
    n += 1;
    const root = join(dir, `s${n}`);
    mkdirSync(root);
    for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content);
    return root;
  };
  const suggest = (files: Record<string, string>) => Effect.runPromise(suggestedWorktreeSetup(folder(files)));

  plainTest("pnpm workspace: build every package (node_modules come from main's mirror)", async () => {
    expect(await suggest({ "pnpm-lock.yaml": "", "pnpm-workspace.yaml": "packages:\n  - packages/*\n" })).toBe("pnpm -r --if-present build");
  });
  plainTest("pnpm single package: its build script, or nothing", async () => {
    expect(await suggest({ "pnpm-lock.yaml": "", "package.json": '{"scripts":{"build":"tsc"}}' })).toBe("pnpm run build");
    expect(await suggest({ "pnpm-lock.yaml": "", "package.json": "{}" })).toBe("");
  });
  plainTest("npm, yarn, bun: install (their worktrees get no node_modules), then the build when there is one", async () => {
    expect(await suggest({ "package-lock.json": "", "package.json": '{"scripts":{"build":"vite build"}}' })).toBe(
      "npm ci --prefer-offline && npm run build",
    );
    expect(await suggest({ "yarn.lock": "", "package.json": "{}" })).toBe("yarn install --frozen-lockfile --prefer-offline");
    expect(await suggest({ "bun.lock": "", "package.json": '{"scripts":{"build":"x"}}' })).toBe("bun install --frozen-lockfile && bun run build");
  });
  plainTest("no lockfile: no suggestion", async () => {
    expect(await suggest({ "README.md": "" })).toBe("");
  });
});

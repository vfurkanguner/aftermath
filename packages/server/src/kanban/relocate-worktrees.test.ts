import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import { afterAll, beforeAll, expect } from "vite-plus/test";
import * as BackgroundJobs from "../db/background-jobs.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Worktrees from "../db/worktrees.js";
import { cardWorktreePath, legacyCardWorktreesDir, setWorktreesHome, worktreesHomeFor } from "../git/worktree-location.js";
import { cliProjectFolderName } from "../sandbox/policy.js";
import { gitTest as test } from "../test-support/git-test.js";
import { relocateLegacyWorktrees } from "./relocate-worktrees.js";

/** AFT-584: the boot move of worktrees made inside a project folder. */

let base = "";
let dataDir = "";
let root = "";
let configDir = "";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Owner", "-c", "user.email=owner@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "pipe",
  })
    .toString()
    .trim();

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "aft-584-boot-")));
  dataDir = join(base, "data");
  mkdirSync(dataDir);
  configDir = join(base, "account");
  setWorktreesHome(worktreesHomeFor(dataDir));
  root = join(base, "proj");
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "a.txt"), "a\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
});

afterAll(() => {
  setWorktreesHome(null);
  if (base !== "") rmSync(base, { recursive: true, force: true });
});

test("boot moves idle legacy worktrees out (row, sessions, empty folder) and keeps a busy one where it is", async () => {
  const sha = git(root, "rev-parse", "HEAD");
  git(root, "worktree", "add", "-q", ".aftermath/worktrees/card-a", "-b", "aftermath/card-a");
  git(root, "worktree", "add", "-q", ".aftermath/worktrees/chat-b", "-b", "aftermath/chat-b");
  git(root, "worktree", "add", "-q", ".aftermath/worktrees/busy", "-b", "aftermath/busy");
  const legacy = (slug: string) => join(legacyCardWorktreesDir(root), slug);
  // The chat's CLI session, kept under the folder the CLI derives from the old cwd.
  const oldSessions = join(configDir, "projects", cliProjectFolderName(legacy("chat-b")));
  mkdirSync(oldSessions, { recursive: true });
  writeFileSync(join(oldSessions, "s1.jsonl"), `${JSON.stringify({ type: "user", cwd: legacy("chat-b") })}\n`);

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "proj", path: root });
      const row = (id: string, slug: string, origin: "card" | "chat") =>
        Worktrees.insert({
          id,
          projectId: project.id,
          cardId: null,
          threadId: null,
          path: legacy(slug),
          branch: `aftermath/${slug}`,
          baseRef: "main",
          baseSha: sha,
          baseDirty: false,
          state: "active",
          origin,
        });
      yield* row("w1", "card-a", "card");
      yield* row("w2", "chat-b", "chat");
      yield* row("w3", "busy", "card");
      // A job Aftermath runs outside the session still runs in `busy`.
      yield* BackgroundJobs.insert({
        id: "j1",
        threadId: "t1",
        kind: "board",
        toolCallId: null,
        command: "sleep 100",
        cwd: legacy("busy"),
        startedAt: new Date().toISOString(),
      });
      const summary = yield* relocateLegacyWorktrees([configDir]);
      const paths = yield* Effect.forEach(["w1", "w2", "w3"], (id) =>
        Worktrees.get(id).pipe(Effect.map((w) => (Option.isSome(w) ? w.value.path : null))),
      );
      return { summary, paths };
    }).pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie),
  );

  expect(result.summary).toEqual({ moved: 2, kept: 1 });
  expect(result.paths).toEqual([cardWorktreePath(root, "card-a"), cardWorktreePath(root, "chat-b"), legacy("busy")]);
  expect(existsSync(join(cardWorktreePath(root, "card-a"), "a.txt"))).toBe(true);
  expect(git(cardWorktreePath(root, "chat-b"), "rev-parse", "--abbrev-ref", "HEAD")).toBe("aftermath/chat-b");
  expect(existsSync(legacy("card-a"))).toBe(false);
  // The busy one still works at its old path, so the legacy folder stays (not empty).
  expect(git(legacy("busy"), "rev-parse", "--abbrev-ref", "HEAD")).toBe("aftermath/busy");
  expect(existsSync(legacyCardWorktreesDir(root))).toBe(true);
  // The chat resumes from the new cwd's folder, its transcript's cwd rewritten.
  const moved = join(configDir, "projects", cliProjectFolderName(cardWorktreePath(root, "chat-b")), "s1.jsonl");
  expect(JSON.parse(readFileSync(moved, "utf8").trim()).cwd).toBe(cardWorktreePath(root, "chat-b"));
});

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { TurnChanges } from "@aftermath/contracts";
import { Context, Effect, Exit, Layer, Option } from "effect";
import type { Scope } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, beforeEach, expect } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { isOutsideCwd } from "../chat/approval-gate.js";
import { ChatService } from "../chat/chat-service.js";
import { makeCheckpoints, repoCheckpointId } from "../chat/checkpoints.js";
import { changesInRepos, reposToUndo } from "../chat/repo-turns.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import { named } from "../db/repo-names.js";
import * as Threads from "../db/threads.js";
import * as Worktrees from "../db/worktrees.js";
import { baseOf } from "../handlers/review.js";
import { setWorktreesHome } from "../git/worktree-location.js";
import { KanbanEngine } from "../kanban/engine.js";
import { reposUnder } from "../remote/find-repos.js";
import { gitTest as test } from "../test-support/git-test.js";
import { WorktreeChatService, worktreeChatServiceLayer } from "../worktree-chats/service.js";
import * as Repos from "./service.js";

/* Several repositories in one project, on real folders and a real database. */

let R = "";
const p = (rel: string) => join(R, rel);
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd }).toString().trim();
const repo = (rel: string) => {
  mkdirSync(p(rel), { recursive: true });
  git(p(rel), "init", "-q", "-b", "main");
  writeFileSync(join(p(rel), "a.txt"), `${rel}\n`);
  git(p(rel), "add", ".");
  git(p(rel), "commit", "-q", "-m", "init");
  return p(rel);
};

beforeEach(() => {
  R = realpathSync(mkdtempSync(join(tmpdir(), "project-repos-")));
  for (const name of ["shop/web", "shop/api", "shop/app"]) repo(name);
  mkdirSync(p("data"));
  setWorktreesHome(p("worktrees"));
});
afterEach(() => rmSync(R, { recursive: true, force: true }));

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient | Scope.Scope>) => Effect.runPromise(effect.pipe(Effect.provide(dbLayer(p("data"))), Effect.scoped));

const AGENT = { id: "claude", models: [{ id: "m", label: "M" }] };
/** The worktree service over the real database and git; the engine's locks and the chat service are stand-ins. */
const chats = (over: { readonly refuse?: () => boolean } = {}) =>
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const pass = (_: string, effect: Effect.Effect<unknown, unknown>) => effect;
    const chat = {
      getAgents: () => [AGENT],
      workspaceChanged: Effect.void,
      reposJoined: () => Effect.void,
      threadView: (id: string) => Threads.get(id).pipe(Effect.flatMap(Effect.fromOption), Effect.provideContext(db)),
      createThreadInternal: (t: Parameters<typeof Threads.insert>[0]) =>
        over.refuse?.() === true ? Effect.die("no") : Threads.insert({ ...t, id: "th" }).pipe(Effect.provideContext(db)),
    };
    const layer = worktreeChatServiceLayer.pipe(
      Layer.provide(Layer.succeed(KanbanEngine, { withProject: pass, withGit: pass } as never)),
      Layer.provide(Layer.succeed(ChatService, chat as never)),
      Layer.provide(Layer.succeed(AccountService, { list: () => Effect.succeed([{ id: "claude-default", kind: "claude", isDefault: true }]), contextFor: () => Effect.succeed({ id: "claude-default" }), get: () => Effect.succeed({ id: "claude-default", kind: "claude" }) } as never)),
      Layer.provide(Layer.succeedContext(db)),
    );
    return Context.get(yield* Layer.build(layer), WorktreeChatService);
  });
const ask = { agent: "claude" as const, model: "m", permissionMode: "auto" as const, title: "Profile photos", accountId: "claude-default" };

test("a folder's repositories are found, its own included", async () => {
  expect((await reposUnder(p("shop"))).map((r) => r.name).sort()).toEqual(["api", "app", "web"]);
  expect((await reposUnder(p("shop/web"))).map((r) => r.name)).toEqual(["web"]);
});

test("a project of several folders: one row in the list, its own folder first; the others can leave and be projects too", async () => {
  await run(
    Effect.gen(function* () {
      const project = yield* Repos.create("Shop", [p("shop/web"), p("shop/api")]);
      expect(project).toMatchObject({ name: "Shop", path: p("shop/web"), repos: [{ id: project.id, name: "web" }, { name: "api" }] });
      expect((yield* Projects.list()).map((x) => x.name)).toEqual(["Shop"]);
      expect(yield* Projects.list({ includeRepos: true })).toHaveLength(2);
      expect(yield* Repos.add(project.id, p("shop/api")).pipe(Effect.flip)).toMatchObject({ reason: "registered" });
      yield* Repos.add(project.id, p("shop/app"));
      const api = project.repos![1]!.id;
      expect(yield* Repos.read(project.id)).toMatchObject({ mergeTogether: true, mergeFirst: project.id, repos: [{ branch: "main", missing: false }, {}, { name: "app" }] });
      yield* Repos.setMerging(project.id, { first: api });
      yield* Repos.setMerging(project.id, { together: false });
      expect(yield* Repos.read(project.id)).toMatchObject({ mergeTogether: false, mergeFirst: api });

      // Added on its own as well: in the list, and still in Shop.
      yield* Projects.insertOrGet({ name: "api", path: p("shop/api") });
      expect((yield* Projects.list()).map((x) => x.name)).toEqual(["Shop", "api"]);
      // Removed as a project it stays Shop's, archived or not.
      yield* Projects.setArchived(api, true);
      yield* Projects.remove(api);
      expect((yield* Projects.archivedIds).size).toBe(0);
      expect((yield* Projects.list()).map((x) => x.name)).toEqual(["Shop"]);
      expect((yield* Repos.read(project.id)).repos).toHaveLength(3);

      expect(yield* Repos.remove(project.id, project.id).pipe(Effect.flip)).toMatchObject({ reason: "main" });
      yield* Repos.remove(project.id, api);
      expect((yield* Repos.read(project.id)).repos.map((r) => r.name)).toEqual(["web", "app"]);
      expect(yield* Projects.list({ includeRepos: true })).toHaveLength(2);
    }),
  );
});

test("folders of the same name are told apart by the one above", () => {
  expect(named([{ path: "/w/ios/app" }, { path: "/w/web/app" }, { path: "/w/api" }, { path: "/x/ios/app" }]).map((r) => r.name)).toEqual(["w/ios/app", "web/app", "api", "x/ios/app"]);
});

test("a moved folder reads as missing until it is found again", async () => {
  await run(
    Effect.gen(function* () {
      const project = yield* Repos.create("Shop", [p("shop/web"), p("shop/api")]);
      const api = project.repos![1]!.id;
      execFileSync("mv", [p("shop/api"), p("shop/server")]);
      expect((yield* Repos.read(project.id)).repos[1]).toMatchObject({ missing: true, branch: null });
      expect(yield* Repos.move(project.id, api, p("shop/web")).pipe(Effect.flip)).toMatchObject({ reason: "registered" });
      yield* Repos.move(project.id, api, p("shop/server"));
      expect((yield* Repos.read(project.id)).repos[1]).toMatchObject({ id: api, name: "server", missing: false });
    }),
  );
});

test("a thread on two repositories has one branch name in both, free in each", async () => {
  await run(
    Effect.gen(function* () {
      const project = yield* Repos.create("Shop", [p("shop/web"), p("shop/api"), p("shop/app")]);
      const [, api, app] = project.repos!;
      // Taken in one of them only: neither uses it.
      git(p("shop/api"), "branch", "aftermath/profile-photos");
      const service = yield* chats();
      const thread = yield* service.create({ ...ask, projectId: project.id, repos: [api!.id] });
      const own = Option.getOrThrow(yield* Worktrees.byThread(thread.id));
      const [other, ...rest] = yield* Worktrees.reposOfThread(thread.id);
      expect(rest).toEqual([]);
      expect(other!.branch).toBe(own.branch);
      expect(own.branch).not.toBe("aftermath/profile-photos");
      expect(git(other!.path, "branch", "--show-current")).toBe(own.branch);
      expect(Option.getOrThrow(yield* Threads.get(thread.id)).repos).toEqual([{ id: project.id, name: "web" }, { id: api!.id, name: "api" }]);
      // Held by its thread, so no orphan of either repository.
      expect(yield* Worktrees.listOrphans(api!.id)).toEqual([]);

      const more = yield* service.addRepo(thread.id, app!.id);
      expect(more.repos?.map((r) => r.name)).toEqual(["web", "api", "app"]);
      expect(yield* Worktrees.reposOfThread(thread.id).pipe(Effect.map((rows) => rows.map((r) => basename(r.path))))).toEqual([basename(own.path), basename(own.path)]);

      // Each repository's own diff base; one the thread is not in has none.
      expect(yield* baseOf(thread.id, undefined, api!.id)).toMatchObject({ workdir: other!.path, base: { branch: own.branch } });
      expect(yield* baseOf(thread.id, undefined, project.id)).toMatchObject({ workdir: own.path });
      expect(yield* baseOf(thread.id, undefined, "nope").pipe(Effect.flip)).toMatchObject({ what: "repository" });
    }),
  );
});

test("a thread that could not be made leaves no worktree in any repository", async () => {
  await run(
    Effect.gen(function* () {
      const project = yield* Repos.create("Shop", [p("shop/web"), p("shop/api")]);
      const service = yield* chats({ refuse: () => true });
      expect(Exit.isFailure(yield* Effect.exit(service.create({ ...ask, projectId: project.id, repos: [project.repos![1]!.id] })))).toBe(true);
      for (const folder of ["shop/web", "shop/api"]) {
        expect(git(p(folder), "worktree", "list").split("\n")).toHaveLength(1);
        expect(git(p(folder), "branch", "--list", "aftermath/*")).toBe("");
      }
    }),
  );
});

test("a thread's other worktrees are its own work: writes there never count as outside, but their guarded files do", () => {
  const scope = { deniedDirs: [], projectRoot: p("shop/web"), configRoots: [p("shop/web"), p("shop/api")], rememberedFolders: [], writableRoots: [] };
  const write = (path: string, folders: string[]) => isOutsideCwd(p("shop/web"), "Write", { file_path: path, content: "x" }, [], false, { ...scope, folders });
  expect(write(p("shop/api/src/a.ts"), [])).toBe(true);
  expect(write(p("shop/api/src/a.ts"), [p("shop/api")])).toBe(false);
  expect(write(p("shop/app/src/a.ts"), [p("shop/api")])).toBe(true);
  expect(write(p("shop/api/.claude/settings.json"), [p("shop/api")])).toBe(true);
});

const changes = (path: string, undo = true): TurnChanges => ({ type: "turn-changes", files: [{ path, status: "modified", additions: 1, deletions: 0 }], undo });

test("a turn's changes in two repositories are one card, undone in both or in one", () => {
  const both = changesInRepos([{ repo: "web", changes: changes("a") }, { repo: "api", changes: changes("b") }, { repo: "app", changes: null }])!;
  expect(both).toMatchObject({ undo: true, files: [{ path: "a", repo: "web" }, { path: "b", repo: "api" }] });
  expect(changesInRepos([{ repo: "web", changes: changes("a") }, { repo: "api", changes: changes("b", false) }])!.undo).toBe(false);
  expect(changesInRepos([{ repo: "web", changes: null }])).toBeNull();
  expect(reposToUndo([both])).toEqual(["web", "api"]);
  expect(reposToUndo([both, { type: "turn-undone", files: 1, repos: ["api"] }])).toEqual(["web"]);
  expect(reposToUndo([both, { type: "turn-undone", files: 2 }])).toEqual([]);
  expect(reposToUndo([changes("a")])).toEqual([]);
});

test("each repository has its own checkpoint; a check moves nothing", async () => {
  const checkpoints = makeCheckpoints(p("store"), () => Effect.void);
  const turnId = "0b9f6c1e-4d2a-4f7e-9a51-2c8d3e7f1a60";
  const id = repoCheckpointId(turnId, turnId);
  const folder = { root: p("shop/api"), cwd: p("shop/api") };
  await Effect.runPromise(checkpoints.begin({ threadId: "th", turnId: id, folder, keep: true }));
  writeFileSync(p("shop/api/a.txt"), "changed\n");
  const ended = await Effect.runPromise(checkpoints.end({ turnId: id, named: new Set() }));
  expect(ended?.undo).toBe(true);
  await Effect.runPromise(checkpoints.leave("th", id));
  expect(await Effect.runPromise(checkpoints.undo({ threadId: "th", turnId: id, folder, check: true }))).toBe(1);
  expect(git(p("shop/api"), "status", "--porcelain")).toBe("M a.txt");
  expect(await Effect.runPromise(checkpoints.undo({ threadId: "th", turnId: id, folder }))).toBe(1);
  expect(git(p("shop/api"), "status", "--porcelain")).toBe("");
});

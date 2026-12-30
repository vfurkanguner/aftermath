import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Option, PubSub, Stream } from "effect";
import type { Scope } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, beforeEach, expect } from "vite-plus/test";
import type { ThreadActivity } from "../chat/chat-service.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Pulls from "../db/thread-pulls.js";
import * as Threads from "../db/threads.js";
import * as Worktrees from "../db/worktrees.js";
import { createWorktree } from "../git/worktree.js";
import { setWorktreesHome } from "../git/worktree-location.js";
import * as Repos from "../project-repos/service.js";
import { gitTest as test } from "../test-support/git-test.js";
import { makeThreadPulls, type ThreadPullsShape } from "./service.js";
import { viewOf } from "./state.js";

/* A thread's pull requests on real repositories, with bare remotes and a stand-in `gh` that keeps its own state. */

let R = "";
const p = (rel: string) => join(R, rel);
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" }).toString().trim();

/** What GitHub knows, by repository: `state.json`, read and written by the stand-in too. */
interface Fake {
  readonly prs: Record<string, { number: number; state: string; head: string; checks: unknown[]; mergeable: string; mergedAt: string | null; title: string; body: string; refuse?: string }>;
  calls: string[];
}
const state = (): Record<string, Fake> => JSON.parse(readFileSync(p("state.json"), "utf8")) as Record<string, Fake>;
const change = (repo: string, number: number, to: Partial<Fake["prs"][string]>) => {
  const s = state();
  Object.assign(s[repo]!.prs[number]!, to);
  writeFileSync(p("state.json"), JSON.stringify(s));
};
const OK = { name: "test", status: "COMPLETED", conclusion: "SUCCESS" };
const BAD = { name: "photo", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/7/job/8" };
const RUNS = { name: "test", status: "IN_PROGRESS" };

const GH = `
const fs = require("node:fs"), path = require("node:path"), { execFileSync } = require("node:child_process");
const file = process.env.FAKE_GH_STATE, a = process.argv.slice(2);
const git = (...x) => execFileSync("git", x).toString().trim();
const remote = git("remote", "get-url", "origin").replace("file://", ""), repo = path.basename(remote, ".git");
// Two repositories are asked at once: one at a time with the file.
for (;;) { try { fs.mkdirSync(file + ".lock"); break; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } }
process.on("exit", () => fs.rmdirSync(file + ".lock"));
const s = JSON.parse(fs.readFileSync(file, "utf8")), me = s[repo];
const opt = (n) => { const i = a.findIndex((x) => x === "--" + n || x.startsWith("--" + n + "=")); return i < 0 ? undefined : a[i].includes("=") ? a[i].slice(n.length + 3) : a[i + 1]; };
const out = (v) => process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
const save = () => fs.writeFileSync(file, JSON.stringify(s));
me.calls.push(a.slice(0, 3).join(" "));
save();
const pr = me.prs[a[2]], cmd = a[0] + " " + a[1];
const sha = (b) => git("--git-dir", remote, "rev-parse", b);
if (cmd === "repo view") out(a.includes("defaultBranchRef") ? "main" : { squashMergeAllowed: true, mergeCommitAllowed: true, rebaseMergeAllowed: false });
else if (cmd === "pr list") out(Object.values(me.prs).filter((x) => x.head === opt("head") && x.state === "OPEN").map((x) => ({ number: x.number, url: "https://github.com/o/" + repo + "/pull/" + x.number, isCrossRepository: false })));
else if (cmd === "pr create") {
  if (me.noCreate) { process.stderr.write("GraphQL: no"); process.exit(1); }
  const n = me.next++;
  me.prs[n] = { number: n, state: "OPEN", head: opt("head"), checks: me.checks, mergeable: "MERGEABLE", mergedAt: null, title: opt("title"), body: fs.readFileSync(0, "utf8") };
  save();
  out("https://github.com/o/" + repo + "/pull/" + n + "\\n");
} else if (cmd === "pr view") {
  if (a.includes("id")) out("ID" + pr.number);
  else out({ number: pr.number, state: pr.state, headRefOid: sha(pr.head), headRefName: pr.head, mergeable: pr.mergeable, mergeStateStatus: pr.blocked ? "BLOCKED" : "CLEAN", mergedAt: pr.mergedAt, statusCheckRollup: pr.checks });
} else if (cmd === "pr merge") {
  if (pr.refuse) { process.stderr.write(pr.refuse); process.exit(1); }
  if (sha(pr.head) !== opt("match-head-commit")) { process.stderr.write("head changed"); process.exit(1); }
  pr.state = "MERGED"; pr.mergedAt = new Date().toISOString();
  s.order = [...(s.order || []), repo]; save();
} else if (cmd === "run view") out("job\\tstep\\t2026-01-01T00:00:00.0Z the photo is missing\\n");
else if (cmd === "api graphql") {
  const n = me.next++;
  me.prs[n] = { number: n, state: "OPEN", head: "main", checks: [], mergeable: "MERGEABLE", mergedAt: null, title: "Revert", body: "" };
  save();
  out({ number: n, url: "https://github.com/o/" + repo + "/pull/" + n });
}
`;

const makeRepo = (name: string) => {
  git(R, "init", "-q", "--bare", "-b", "main", p(`${name}.git`));
  mkdirSync(p(name));
  git(p(name), "init", "-q", "-b", "main");
  writeFileSync(p(`${name}/a.txt`), "one\n");
  git(p(name), "add", ".");
  git(p(name), "commit", "-q", "-m", "init");
  git(p(name), "remote", "add", "origin", `file://${p(`${name}.git`)}`);
  git(p(name), "push", "-q", "origin", "main");
};

beforeEach(() => {
  R = realpathSync(mkdtempSync(join(tmpdir(), "thread-pulls-")));
  for (const name of ["web", "api"]) makeRepo(name);
  mkdirSync(p("data"));
  setWorktreesHome(p("worktrees"));
  writeFileSync(p("state.json"), JSON.stringify({ web: { prs: {}, calls: [], next: 212, checks: [OK] }, api: { prs: {}, calls: [], next: 84, checks: [OK] } }));
  writeFileSync(p("gh"), `#!${process.execPath}\n${GH}`, { mode: 0o755 });
  process.env.AFTERMATH_TEST_GH_BIN = p("gh");
  process.env.FAKE_GH_STATE = p("state.json");
});
afterEach(() => {
  delete process.env.AFTERMATH_TEST_GH_BIN;
  delete process.env.FAKE_GH_STATE;
  rmSync(R, { recursive: true, force: true });
});

interface World {
  readonly pulls: ThreadPullsShape;
  readonly dir: (name: "web" | "api") => string;
  readonly id: (name: "web" | "api") => string;
  readonly sent: string[];
  readonly set: Effect.Effect<Pulls.StoredPulls>;
  readonly say: (a: ThreadActivity) => Effect.Effect<unknown>;
  running: boolean;
  now: number;
}

/** A thread that changed one file in each of two repositories, api's pull request to merge first. */
const world = <A, E>(body: (w: World) => Effect.Effect<A, E, SqlClient.SqlClient | Scope.Scope>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      const project = yield* Repos.create("shop", [p("web"), p("api")]);
      const apiId = project.repos![1]!.id;
      yield* Repos.setMerging(project.id, { first: apiId });
      const dirs: Record<string, string> = {};
      const make = (name: string, projectId: string, bind: string | null) =>
        Effect.gen(function* () {
          const sha = git(p(name), "rev-parse", "HEAD");
          let id = "";
          yield* createWorktree(p(name), "photos", sha, (slot) =>
            Worktrees.insert({ id: (id = `w-${name}`), projectId, cardId: null, threadId: null, path: (dirs[name] = slot.path), branch: slot.branch, baseRef: "refs/heads/main", baseSha: sha, baseDirty: false, state: "active", origin: "chat" }).pipe(Effect.provideContext(db), Effect.asVoid),
          );
          if (bind !== null) yield* Worktrees.bindRepoThread(id, bind);
        });
      yield* make("web", project.id, null);
      yield* Threads.insert({ id: "th", projectId: project.id, title: "Profile photos", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default", bindWorktreeId: "w-web" } as never);
      yield* make("api", apiId, "th");
      for (const n of ["web", "api"]) writeFileSync(join(dirs[n]!, "a.txt"), `one\n${n}\n`);
      const hub = yield* PubSub.unbounded<ThreadActivity>();
      const sent: string[] = [];
      const w: World = {
        pulls: undefined as never,
        dir: (n) => dirs[n]!,
        id: (n) => (n === "web" ? project.id : apiId),
        sent,
        set: Pulls.get("th").pipe(Effect.provideContext(db), Effect.map((s) => s!)),
        say: (a) => PubSub.publish(hub, a),
        running: false,
        now: 1_000_000,
      };
      const pulls = makeThreadPulls({
        db,
        now: () => w.now,
        everyMs: 3_600_000,
        chat: {
          threadView: (id) => Threads.get(id).pipe(Effect.map((t) => ({ ...Option.getOrThrow(t), status: w.running ? "running" : "idle" }) as never), Effect.provideContext(db)),
          sendMessage: (_id, text) => Effect.sync(() => (sent.push(text), { turnId: "t" })),
          workspaceChanged: Effect.void,
          activity: Stream.fromPubSub(hub),
        },
        withGit: (_id, e) => e,
        testAllowFileProtocol: true,
        log: (line) => Effect.die(new Error(line)),
      });
      return yield* body(Object.assign(w, { pulls }));
    }).pipe(Effect.provide(dbLayer(p("data"))), Effect.scoped),
  );
/** Two looks once the checks had time to show up. */
const settled = (w: World) => Effect.suspend(() => ((w.now += 2 * 60_000), Effect.andThen(w.pulls.look, w.pulls.look)));
const states = (s: Pulls.StoredPulls) => s.pulls.map((x) => `${x.name}:${x.state}`);
const why = <A>(e: Effect.Effect<A, unknown>) => Effect.exit(e).pipe(Effect.map((x) => (Exit.isFailure(x) ? JSON.stringify(x.cause) : "")));
const ended = (w: World, outcome: "completed" | "interrupted") =>
  Effect.andThen(w.say({ type: "turn-ended", threadId: "th", turnId: "t", outcome, origin: "owner", at: 1 } as ThreadActivity), w.say({ type: "thread-idle", threadId: "th" }));
const until = (check: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    for (let i = 0; i < 200; i += 1) {
      if (yield* check) return;
      yield* Effect.sleep("50 millis");
    }
    throw new Error("it did not happen");
  });

test("two pull requests open in the project's order and merge in it once both pass", () =>
  world((w) =>
    Effect.gen(function* () {
      expect(yield* w.pulls.plan("th")).toEqual({ title: "Profile photos", together: true, repos: [{ id: w.id("api"), name: "api" }, { id: w.id("web"), name: "web" }] });
      w.running = true;
      expect(yield* why(w.pulls.open("th", "Add photos"))).toContain("agent-running");
      w.running = false;
      yield* w.pulls.open("th", "Add photos");
      expect((yield* w.set).pulls.map((x) => [x.name, x.number])).toEqual([["api", 84], ["web", 212]]);
      expect(git(w.dir("api"), "log", "-1", "--format=%s")).toBe("Add photos");
      expect(state().web!.prs[212]!.body).toBe("Part of one change in api and web. They merge together.");
      // One still runs: neither merges.
      change("web", 212, { checks: [OK, RUNS] });
      yield* settled(w);
      expect(states(yield* w.set)).toEqual(["api:passed", "web:checking"]);
      // Passed, but the thread works again, then has a change that is not in the pull request.
      change("web", 212, { checks: [OK] });
      w.running = true;
      yield* settled(w);
      w.running = false;
      writeFileSync(join(w.dir("web"), "b.txt"), "more\n");
      yield* w.pulls.look;
      expect((yield* w.set).pulls.map((x) => x.unpushed)).toEqual([false, true]);
      expect((state() as unknown as { order?: string[] }).order).toBeUndefined();
      yield* w.pulls.push("th", w.id("web"));
      // One check has passed right after the push; another may still show up.
      yield* w.pulls.look;
      yield* w.pulls.look;
      expect(states(yield* w.set)).toEqual(["api:passed", "web:checking"]);
      yield* settled(w);
      expect((state() as unknown as { order?: string[] }).order).toEqual(["api", "web"]);
      expect(states(yield* w.set)).toEqual(["api:merged", "web:merged"]);
      // Nothing is left to ask GitHub about, nor to open.
      expect(yield* Pulls.listOpen()).toEqual([]);
      expect((yield* w.pulls.plan("th")).repos).toEqual([]);
      // The next set, for one of them: the other, merged two sets ago, is not proposed again.
      writeFileSync(join(w.dir("web"), "c.txt"), "next\n");
      yield* w.pulls.open("th", "Next");
      yield* settled(w);
      yield* w.pulls.merge("th");
      expect(states(yield* w.set)).toEqual(["web:merged"]);
      expect((yield* w.pulls.plan("th")).repos).toEqual([]);
    }),
  ));

test("a try that stopped half-way goes on with what is open already", () =>
  world((w) =>
    Effect.gen(function* () {
      const s = state();
      writeFileSync(p("state.json"), JSON.stringify({ ...s, web: { ...s.web, noCreate: true } }));
      expect(yield* why(w.pulls.open("th", "Add photos"))).toContain("web: ");
      expect(yield* Pulls.get("th")).toBeNull();
      const t = state();
      writeFileSync(p("state.json"), JSON.stringify({ ...t, web: { ...t.web, noCreate: false } }));
      yield* w.pulls.open("th", "Add photos");
      expect((yield* w.set).pulls.map((x) => x.number)).toEqual([84, 212]);
      expect(yield* why(w.pulls.open("th", "Again"))).toContain("open already");
    }),
  ));

test("without checks nothing merges until the owner says so; a refused merge waits for them too", () =>
  world((w) =>
    Effect.gen(function* () {
      yield* w.pulls.open("th", "Add photos");
      change("api", 84, { checks: [], refuse: "Pull request is not allowed" });
      change("web", 212, { checks: [] });
      yield* w.pulls.look;
      expect(states(yield* w.set)).toEqual(["api:checking", "web:checking"]);
      w.now += 3 * 60_000;
      yield* w.pulls.look;
      yield* w.pulls.look;
      expect(yield* w.set).toMatchObject({ asks: true, agreed: false });
      expect(states(yield* w.set)).toEqual(["api:passed", "web:passed"]);
      yield* w.pulls.merge("th");
      yield* w.pulls.look;
      // The first was refused, so the second did not go either, and it is not tried again by itself.
      expect(states(yield* w.set)).toEqual(["api:stuck", "web:passed"]);
      expect(state().api!.calls.filter((c) => c.startsWith("pr merge"))).toHaveLength(1);
      change("api", 84, { refuse: "" });
      yield* w.pulls.merge("th");
      expect(states(yield* w.set)).toEqual(["api:merged", "web:merged"]);
    }),
  ));

test("a failed check goes to the agent; what it changes is pushed when its turn completes", () =>
  world((w) =>
    Effect.gen(function* () {
      yield* w.pulls.start;
      yield* w.pulls.open("th", "Add photos");
      change("web", 212, { checks: [OK, BAD] });
      yield* w.pulls.look;
      expect((yield* w.set).pulls[1]).toMatchObject({ state: "failed", note: "photo", passed: 1, total: 2 });
      yield* w.pulls.fix("th", w.id("web"));
      expect(w.sent[0]).toContain('The check "photo" failed on web #212.');
      expect(w.sent[0]).toContain("the photo is missing");
      const before = git(w.dir("web"), "rev-parse", "HEAD");
      writeFileSync(join(w.dir("web"), "a.txt"), "one\nweb, half\n");
      yield* ended(w, "interrupted");
      yield* until(Effect.map(w.set, (s) => !s.pulls[1]!.fixing));
      expect(git(w.dir("web"), "rev-parse", "HEAD")).toBe(before);
      yield* w.pulls.fix("th", w.id("web"));
      writeFileSync(join(w.dir("web"), "a.txt"), "one\nweb, fixed\n");
      change("web", 212, { checks: [OK] });
      yield* ended(w, "completed");
      yield* until(Effect.map(w.set, (s) => !s.pulls[1]!.fixing));
      yield* settled(w);
      expect(states(yield* w.set)).toEqual(["api:merged", "web:merged"]);
      expect(git(p("web.git"), "show", "aftermath/photos:a.txt")).toBe("one\nweb, fixed");
    }),
  ));

test("one merged and the other in conflict: the merge is begun for the agent, or the first is taken back", () =>
  world((w) =>
    Effect.gen(function* () {
      yield* w.pulls.start;
      yield* w.pulls.open("th", "Add photos");
      change("api", 84, { state: "MERGED", mergedAt: new Date().toISOString() });
      writeFileSync(p("web/a.txt"), "one\nsomeone else\n");
      git(p("web"), "commit", "-qam", "theirs");
      git(p("web"), "push", "-q", "origin", "main");
      change("web", 212, { mergeable: "CONFLICTING" });
      yield* w.pulls.look;
      expect((yield* w.set).pulls.map((x) => [x.state, x.note])).toEqual([["merged", ""], ["conflict", "a.txt"]]);
      yield* w.pulls.fix("th", w.id("web"));
      expect(w.sent[0]).toContain("conflict markers in a.txt");
      expect(readFileSync(join(w.dir("web"), "a.txt"), "utf8")).toContain("<<<<<<<");
      writeFileSync(join(w.dir("web"), "a.txt"), "one\nsomeone else\nweb\n");
      change("web", 212, { mergeable: "MERGEABLE", checks: [RUNS] });
      yield* ended(w, "completed");
      yield* until(Effect.map(w.set, (s) => s.pulls[1]!.state === "checking" && !s.pulls[1]!.fixing));
      expect(git(p("web.git"), "show", "aftermath/photos:a.txt")).toBe("one\nsomeone else\nweb");
      expect(git(w.dir("web"), "log", "-1", "--format=%p").split(" ")).toHaveLength(2);
      yield* w.pulls.takeBack("th", w.id("api"));
      // Its checks may still show up: it does not merge at once.
      yield* w.pulls.look;
      expect((yield* w.set).pulls[0]!.back).toMatchObject({ number: 85, merged: false });
      yield* settled(w);
      expect((yield* w.set).pulls[0]!.back).toEqual({ number: 85, url: "https://github.com/o/api/pull/85", merged: true });
      // The other one passes: it was to go with the first, so it asks.
      change("web", 212, { checks: [OK] });
      yield* settled(w);
      expect(yield* w.set).toMatchObject({ asks: true });
      expect(states(yield* w.set)).toEqual(["api:merged", "web:passed"]);
    }),
  ));

test("a repository changed after the others' pull requests opened holds them, and gets one of its own", () =>
  world((w) =>
    Effect.gen(function* () {
      const mine = readFileSync(join(w.dir("web"), "a.txt"), "utf8");
      git(w.dir("web"), "checkout", "-q", "--", "a.txt");
      yield* w.pulls.open("th", "Add photos");
      expect((yield* w.set).pulls.map((x) => x.name)).toEqual(["api"]);
      expect((yield* w.set).together).toBe(false);
      // As when a third repository was in the set and had merged before.
      yield* Pulls.set("th", { ...(yield* w.set), together: true });
      writeFileSync(join(w.dir("web"), "a.txt"), mine);
      yield* settled(w);
      expect(yield* w.set).toMatchObject({ more: ["web"], pulls: [{ state: "passed" }] });
      // Not even when the owner said that they merge.
      yield* w.pulls.merge("th");
      expect(states(yield* w.set)).toEqual(["api:passed"]);
      expect((yield* w.pulls.plan("th")).repos.map((r) => r.name)).toEqual(["web"]);
      yield* w.pulls.open("th", "The web part");
      expect(state().web!.prs[212]!.body).toBe("Part of one change in api and web. They merge together.");
      yield* settled(w);
      expect(states(yield* w.set)).toEqual(["api:merged", "web:merged"]);
    }),
  ));

test("a fix Aftermath stopped in is no longer being fixed after the start", () =>
  world((w) =>
    Effect.gen(function* () {
      yield* w.pulls.open("th", "Add photos");
      change("web", 212, { checks: [BAD] });
      yield* w.pulls.look;
      yield* w.pulls.fix("th", w.id("web"));
      expect((yield* w.set).pulls[1]!.fixing).toBe(true);
      const at = git(w.dir("web"), "rev-parse", "HEAD");
      writeFileSync(join(w.dir("web"), "a.txt"), "one\nweb, half\n");
      yield* w.pulls.start;
      expect((yield* w.set).pulls[1]!.fixing).toBe(false);
      expect(git(w.dir("web"), "rev-parse", "HEAD")).toBe(at);
    }),
  ));

test("checks of the commit before a push are not the pull request's", () => {
  const pull = { repoId: "r", name: "web", number: 1, url: "", state: "checking", passed: 0, total: 0, note: "", fixing: false, unpushed: false, mergedAt: null, back: null, branch: "b", base: "main", sha: "new", head: "new", pushedAt: 0, run: null } as const;
  const standing = { state: "OPEN", headSha: "old", mergeable: "MERGEABLE", blocked: false, mergedAt: null, checks: [{ name: "t", state: "passed", url: "" }] } as const;
  const passed = { ...standing, headSha: "new" };
  const LATER = 90_000;
  /** What the second of two looks says. */
  const twice = (s: Parameters<typeof viewOf>[1], now: number) => viewOf(viewOf(pull, s, now), s, now).state;
  expect(twice(standing, 1_000)).toBe("checking");
  // Others may not have shown up yet.
  expect(twice(passed, 1_000)).toBe("checking");
  expect(viewOf(pull, passed, LATER).state).toBe("checking");
  expect(twice(passed, LATER)).toBe("passed");
  expect(viewOf(viewOf(pull, passed, LATER), { ...passed, checks: [...passed.checks, ...passed.checks] }, LATER).state).toBe("checking");
  expect(twice({ ...passed, blocked: true }, LATER)).toBe("review");
  expect(twice({ ...passed, mergeable: "UNKNOWN" }, LATER)).toBe("checking");
});

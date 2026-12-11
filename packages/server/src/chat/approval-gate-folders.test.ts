import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalDecision, ApproveOutcome, PermissionMode, ThreadEvent } from "@aftermath/contracts";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import * as AllowedPaths from "../db/allowed-paths.js";
import { dbLayer } from "../db/client.js";
import * as Events from "../db/events.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { physicalPath } from "../fs/physical-path.js";
import { ApprovalGate, approvalGateLayer, type TurnGate } from "./approval-gate.js";
import { threadHubLayer } from "./hub.js";

/**
 * Auto-mode approvals (Task 4): the gate reads the project's remembered folders on every ask,
 * offers "Always allow this folder" with the folder it would store, and `approve-folder` stores it.
 * Real directories under one temp root `R`; a real database in `R/data`.
 */

let R = "";
const p = (rel: string): string => join(R, rel);

beforeAll(() => {
  R = physicalPath(mkdtempSync(join(tmpdir(), "gate-folders-")));
  for (const dir of ["proj/.git", "proj/src", "else/.git", "else/src", "data", "cc"]) mkdirSync(p(dir), { recursive: true });
  // A repo with a Claude Code worktree (`claude --worktree`: `<repo>/.claude/worktrees/<name>`).
  git("init");
  git("commit", "--allow-empty", "-m", "init");
  git("worktree", "add", "-b", "wt1", ".claude/worktrees/wt1");
});

const git = (...args: string[]): void => {
  execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "init.defaultBranch=main", ...args], {
    cwd: p("cc"),
    stdio: "ignore",
  });
};

afterAll(() => {
  if (R !== "") rmSync(R, { recursive: true, force: true });
});

const OWNER: TurnGate = { sandboxed: false, forceAsk: false, cardTurn: false, writableRoots: [], projectRoot: "", forbiddenRoots: [] };
const NON_OWNER: TurnGate = { ...OWNER, forceAsk: true, sandboxed: true, accountId: "acct-1" };

interface Harness {
  readonly projectId: string;
  readonly threadId: string;
  /** Runs one ask; when the gate opens a request, answers it with `answer`. */
  readonly ask: (
    filePath: string,
    gate: TurnGate,
    answer?: ApprovalDecision,
  ) => Effect.Effect<{ readonly result: ApproveOutcome; readonly asked: boolean }>;
  readonly events: () => Effect.Effect<ReadonlyArray<ThreadEvent>>;
}

let seq = 0;
const withGate = <A>(
  mode: PermissionMode,
  body: (h: Harness) => Effect.Effect<A, never, SqlClient.SqlClient>,
): Promise<A> => {
  const dataDir = mkdtempSync(join(p("data"), "db-"));
  const layer = approvalGateLayer.pipe(Layer.provideMerge(threadHubLayer), Layer.provideMerge(dbLayer(dataDir)));
  return Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* ApprovalGate;
      const project = yield* Projects.insertOrGet({ name: "proj", path: p("proj") });
      const threadId = `t-${++seq}`;
      yield* Threads.insert({ id: threadId, projectId: project.id, title: "t", agent: "claude", model: "m", permissionMode: mode, accountId: "claude-default" });
      const turnId = "turn-1";
      yield* gate.beginTurn(threadId, turnId);
      let call = 0;
      const h: Harness = {
        projectId: project.id,
        threadId,
        ask: (filePath, turnGate, answer = "approve") =>
          Effect.gen(function* () {
            const opened = yield* Deferred.make<string>();
            const fiber = yield* gate
              .approve(threadId, turnId, { toolCallId: `c-${++call}`, toolName: "Write", input: { file_path: filePath } }, { ...turnGate, projectRoot: p("proj") }, (requestId) =>
                Deferred.succeed(opened, requestId).pipe(Effect.asVoid),
              )
              .pipe(Effect.forkChild);
            const first = yield* Effect.raceFirst(
              Fiber.join(fiber).pipe(Effect.map((result) => ({ done: result }) as const)),
              Deferred.await(opened).pipe(Effect.map((requestId) => ({ requestId }) as const)),
            );
            if ("done" in first) return { result: first.done, asked: false };
            yield* gate.respond(threadId, first.requestId, answer).pipe(Effect.orDie);
            return { result: yield* Fiber.join(fiber), asked: true };
          }),
        events: () => Events.after(threadId, 0, 1000).pipe(Effect.provideService(SqlClient.SqlClient, sqlClient)),
      };
      const sqlClient = yield* SqlClient.SqlClient;
      return yield* body(h);
    }).pipe(Effect.provide(layer), Effect.scoped, Effect.orDie),
  );
};

const requests = (events: ReadonlyArray<ThreadEvent>) => events.flatMap((e) => (e.body.type === "approval-request" ? [e.body] : []));
const resolutions = (events: ReadonlyArray<ThreadEvent>) => events.flatMap((e) => (e.body.type === "approval-resolved" ? [e.body.decision] : []));

test("owner, Auto: an outside write offers the repo top-level; approve-folder stores it and the next write goes through", async () => {
  const out = await withGate("auto", (h) =>
    Effect.gen(function* () {
      const first = yield* h.ask(p("else/src/a.ts"), OWNER, "approve-folder");
      const stored = yield* AllowedPaths.list(h.projectId);
      const second = yield* h.ask(p("else/src/b.ts"), OWNER);
      return { first, second, stored: stored.map((r) => r.path), events: yield* h.events() };
    }),
  );
  expect(out.first).toEqual({ result: "allow", asked: true });
  expect(out.stored).toEqual([p("else")]);
  expect(out.second).toEqual({ result: "allow", asked: false });
  const [request] = requests(out.events);
  expect(request?.allowAlways).toBe("folder");
  expect(request?.folder).toBe(p("else"));
  expect(resolutions(out.events)).toEqual(["approve-folder"]);
});

test("owner: a removed folder stops applying at once (no cache)", async () => {
  const out = await withGate("auto", (h) =>
    Effect.gen(function* () {
      yield* AllowedPaths.add(h.projectId, p("else"));
      const before = yield* h.ask(p("else/src/a.ts"), OWNER);
      yield* AllowedPaths.remove(h.projectId, p("else"));
      const after = yield* h.ask(p("else/src/a.ts"), OWNER, "deny");
      return { before, after };
    }),
  );
  expect(out.before).toEqual({ result: "allow", asked: false });
  expect(out.after).toEqual({ result: "deny", asked: true });
});

test("owner: a dangerous folder gets no offer, and approve-folder is a single approve", async () => {
  const out = await withGate("auto", (h) =>
    Effect.gen(function* () {
      const first = yield* h.ask(p("else/src/a.ts"), { ...OWNER, forbiddenRoots: [p("else")] }, "approve-folder");
      return { first, stored: yield* AllowedPaths.list(h.projectId), events: yield* h.events() };
    }),
  );
  expect(out.first).toEqual({ result: "allow", asked: true });
  expect(out.stored).toEqual([]);
  const [request] = requests(out.events);
  expect(request?.allowAlways).toBe(false);
  expect(request?.folder).toBeUndefined();
  expect(resolutions(out.events)).toEqual(["approve"]);
});

test("owner, Auto: a writable root goes through; never on a non-owner's turn", async () => {
  const out = await withGate("auto", (h) =>
    Effect.gen(function* () {
      const owner = yield* h.ask(p("else/src/a.ts"), { ...OWNER, writableRoots: [p("else")] });
      const nonOwner = yield* h.ask(p("else/src/a.ts"), { ...NON_OWNER, writableRoots: [p("else")] }, "deny");
      return { owner, nonOwner };
    }),
  );
  expect(out.owner).toEqual({ result: "allow", asked: false });
  // Today's non-owner rule: outside the turn's roots is refused unasked, writable root or not.
  expect(out.nonOwner).toEqual({ result: "deny", asked: false });
});

test("non-owner: remembered folders never apply, no folder is offered, approve-folder stores nothing", async () => {
  const out = await withGate("auto", (h) =>
    Effect.gen(function* () {
      yield* AllowedPaths.add(h.projectId, p("else"));
      const ask = yield* h.ask(p("else/src/a.ts"), NON_OWNER, "approve-folder");
      return { ask, stored: yield* AllowedPaths.list(h.projectId), events: yield* h.events() };
    }),
  );
  // The non-owner path (forceAskDenies: outside the turn's roots) refuses it unasked, as today.
  expect(out.ask).toEqual({ result: "deny", asked: false });
  expect(out.stored.map((r) => r.path)).toEqual([p("else")]);
  expect(requests(out.events)).toEqual([]);
});

test("non-owner: an outside-cwd ask within the turn's roots has no folder offer; approve-folder is a single approve", async () => {
  const out = await withGate("auto", (h) =>
    Effect.gen(function* () {
      yield* AllowedPaths.add(h.projectId, p("else"));
      const ask = yield* h.ask(p("else/src/a.ts"), { ...NON_OWNER, configRoots: [p("else")] }, "approve-folder");
      return { ask, stored: yield* AllowedPaths.list(h.projectId), events: yield* h.events() };
    }),
  );
  expect(out.ask).toEqual({ result: "allow", asked: true });
  expect(out.stored.map((r) => r.path)).toEqual([p("else")]);
  const [request] = requests(out.events);
  expect(request?.reason).toBe("outside-cwd");
  expect(request?.allowAlways).toBe(false);
  expect(request?.folder).toBeUndefined();
  expect(resolutions(out.events)).toEqual(["approve"]);
});

test("owner: a Claude Code worktree offers its folder and all worktrees; approve-worktrees stores the worktrees folder", async () => {
  const out = await withGate("auto", (h) =>
    Effect.gen(function* () {
      const first = yield* h.ask(p("cc/.claude/worktrees/wt1/a.ts"), OWNER, "approve-worktrees");
      const stored = yield* AllowedPaths.list(h.projectId);
      const again = yield* h.ask(p("cc/.claude/worktrees/wt1/b.ts"), OWNER);
      // A worktree made after the answer stops asking too.
      git("worktree", "add", "-b", "wt-later", ".claude/worktrees/later");
      const later = yield* h.ask(p("cc/.claude/worktrees/later/c.ts"), OWNER);
      // The repo's Claude config still asks, with nothing to remember.
      const config = yield* h.ask(p("cc/.claude/settings.json"), OWNER, "approve-worktrees");
      return { first, again, later, config, stored: stored.map((r) => r.path), events: yield* h.events() };
    }),
  );
  expect(out.first).toEqual({ result: "allow", asked: true });
  expect(out.stored).toEqual([p("cc/.claude/worktrees")]);
  expect(out.again).toEqual({ result: "allow", asked: false });
  expect(out.later).toEqual({ result: "allow", asked: false });
  expect(out.config).toEqual({ result: "allow", asked: true });
  const [request, configRequest] = requests(out.events);
  expect(request?.allowAlways).toBe("folder");
  expect(request?.folder).toBe(p("cc/.claude/worktrees/wt1"));
  expect(request?.worktreesFolder).toBe(p("cc/.claude/worktrees"));
  expect(configRequest?.allowAlways).toBe(false);
  expect(configRequest?.folder).toBeUndefined();
  expect(configRequest?.worktreesFolder).toBeUndefined();
  // Recorded as a remembered folder; on a request with no worktrees offer it is a single approve.
  expect(resolutions(out.events)).toEqual(["approve-folder", "approve"]);
});

test("owner: approve-folder on a Claude Code worktree stores only that worktree", async () => {
  const out = await withGate("auto", (h) =>
    Effect.gen(function* () {
      git("worktree", "add", "-b", "wt-one", ".claude/worktrees/one");
      git("worktree", "add", "-b", "wt-two", ".claude/worktrees/two");
      const first = yield* h.ask(p("cc/.claude/worktrees/one/a.ts"), OWNER, "approve-folder");
      const same = yield* h.ask(p("cc/.claude/worktrees/one/b.ts"), OWNER);
      const other = yield* h.ask(p("cc/.claude/worktrees/two/a.ts"), OWNER, "deny");
      return { first, same, other, stored: (yield* AllowedPaths.list(h.projectId)).map((r) => r.path) };
    }),
  );
  expect(out.first).toEqual({ result: "allow", asked: true });
  expect(out.same).toEqual({ result: "allow", asked: false });
  expect(out.other).toEqual({ result: "deny", asked: true });
  expect(out.stored).toEqual([p("cc/.claude/worktrees/one")]);
});

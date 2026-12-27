import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentId, EventBody } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Events from "../db/events.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import * as Worktrees from "../db/worktrees.js";
import { handoffTurnsFromEvents } from "./handoff.js";
import { latestPeerEvents, listPeerThreads } from "./peer-threads.js";

/** What `peer_list` and `peer_ask` see, read from stored rows: hand-made ones hid that an open chat has no `archivedAt`. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const boot = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dataDir = mkdtempSync(join(tmpdir(), "peer-threads-"));
  dirs.push(dataDir);
  return Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));
};

const thread = (projectId: string, id: string, agent: AgentId = "claude") =>
  Threads.insert({ id, projectId, title: `Chat ${id}`, agent, model: "default", permissionMode: "auto", accountId: `${agent}-default` });

test("a project's open chats are listed whichever agent runs them, without hidden, archived or other projects' ones", async () => {
  const peers = await boot(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const project = yield* Projects.insertOrGet({ name: "one", path: "/tmp/one" });
      const other = yield* Projects.insertOrGet({ name: "two", path: "/tmp/two" });
      yield* thread(project.id, "older");
      yield* thread(project.id, "antigravity", "antigravity");
      yield* thread(project.id, "hidden");
      yield* thread(project.id, "archived");
      yield* thread(other.id, "elsewhere");
      yield* Threads.setHidden(["hidden"], true);
      yield* Threads.setArchived("archived", true);
      yield* sql`UPDATE threads SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = 'older'`;
      return yield* listPeerThreads(project.id, (id) => id === "antigravity");
    }),
  );
  expect(peers.map((p) => [p.id, p.agent, p.running])).toEqual([
    ["antigravity", "antigravity", true],
    ["older", "claude", false],
  ]);
  expect(peers[0]).toMatchObject({ title: "Chat antigravity", cwd: "/tmp/one", branch: null, isCard: false });
});

test("a chat with its own worktree is listed with that folder and branch", async () => {
  const peers = await boot(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "one", path: "/tmp/one" });
      yield* thread(project.id, "chat");
      yield* Worktrees.insert({
        id: "w",
        projectId: project.id,
        cardId: null,
        threadId: "chat",
        path: "/tmp/one-chat",
        branch: "aftermath/chat",
        baseRef: "main",
        baseSha: "abc",
        baseDirty: false,
        state: "active",
        origin: "chat",
      });
      return yield* listPeerThreads(project.id, () => false);
    }),
  );
  expect(peers).toMatchObject([{ id: "chat", cwd: "/tmp/one-chat", branch: "aftermath/chat", isCard: false }]);
});

const started: EventBody = { type: "turn-started", agent: "claude", model: "default", permissionMode: "auto", accountId: "claude-default" };
const user = (text: string): EventBody => ({ type: "user-message", text });
const reply = (text: string): EventBody => ({ type: "text-delta", partId: "p", text });

const latestOf = (turns: ReadonlyArray<readonly [turnId: string, ...bodies: EventBody[]]>) =>
  boot(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "one", path: "/tmp/one" });
      yield* thread(project.id, "chat");
      for (const [turnId, ...bodies] of turns) for (const body of bodies) yield* Events.append("chat", turnId, body);
      const events = yield* latestPeerEvents("chat");
      return { turns: new Set(events.map((e) => e.turnId)).size, last: handoffTurnsFromEvents(events).at(-1) };
    }),
  );

test("a preview reads the newest turns only, the last reply whole", async () => {
  const turns = Array.from({ length: 10 }, (_, i) => [`t${i}`, user(`q${i}`), started, reply(`a${i} `), reply("end")] as const);
  expect(await latestOf(turns)).toEqual({ turns: 3, last: { user: "q9", reply: "a9 end" } });
  expect(await latestOf([])).toEqual({ turns: 0, last: undefined });
});

test("a preview looks further back when the newest turns have no words or took back older ones", async () => {
  const silent = ["s1", "s2", "s3"].map((id) => [id, started] as const);
  expect((await latestOf([["t1", user("q"), started, reply("a")], ...silent])).last).toEqual({ user: "q", reply: "a" });
  const rewound = await latestOf([
    ["t1", user("kept"), started, reply("a")],
    ["t2", user("gone 1"), started, reply("b")],
    ["t3", user("gone 2"), started, reply("c")],
    ["t4", user("gone 3"), started, reply("d")],
    ["t5", { type: "turns-rewound", fromTurnId: "t2" } as EventBody, started],
  ]);
  expect(rewound.last).toEqual({ user: "kept", reply: "a" });
});

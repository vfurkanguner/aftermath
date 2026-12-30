import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EventBody, PEER_ASKED_ANSWER_MAX, PEER_ASKED_QUESTION_MAX, type ThreadEvent } from "@aftermath/contracts";
import { Effect, Fiber, Layer, Option, Stream } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Events from "../db/events.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { threadEventsFor } from "../handlers/chat.js";
import type { RemoteCaller } from "../remote/signing.js";
import { handoffTurnsFromEvents } from "./handoff.js";
import { ThreadHub, threadHubLayer } from "./hub.js";
import { latestPeerEvents, listPeerThreads, notePeerAsked } from "./peer-threads.js";

/** The note a `peer_ask` leaves, in a real database: what it changes there and, above all, what it does not. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Two chats: `from` asks about `target`, whose turn `u1` is over unless a test starts another. */
const boot = <A>(body: (hub: ThreadHub["Service"], projectId: string) => Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dataDir = mkdtempSync(join(tmpdir(), "peer-asked-"));
  dirs.push(dataDir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const hub = yield* ThreadHub;
      const project = yield* Projects.insertOrGet({ name: "one", path: "/tmp/one" });
      for (const [id, agent] of [["from", "claude"], ["target", "codex"]] as const) {
        yield* Threads.insert({ id, projectId: project.id, title: `Chat ${id}`, agent, model: "default", permissionMode: "auto", accountId: `${agent}-default` });
      }
      return yield* body(hub, project.id);
    }).pipe(Effect.provide(threadHubLayer.pipe(Layer.provideMerge(dbLayer(dataDir)))), Effect.scoped, Effect.orDie),
  );
};

const user = (text: string): EventBody => ({ type: "user-message", text });
const says = (text: string): EventBody => ({ type: "text-delta", partId: "p", text });
const asked = { threadId: "target", question: "Done?", answer: "Two of three.", answeredBy: "codex", incomplete: null } as const;
const stored = (id: string) => Events.after(id, 0, 1_000);
const finished = (hub: ThreadHub["Service"]) => hub.appendAll("target", "u1", [user("Do three things"), says("Did two."), { type: "turn-completed" }]);

test("the note names the chat that asked, under the last turn, and nothing else about the chat changes", async () => {
  const r = await boot((hub, projectId) =>
    Effect.gen(function* () {
      yield* finished(hub);
      const facts = Effect.gen(function* () {
        const { lastSeq: _, ...row } = Option.getOrThrow(yield* Threads.get("target"));
        return {
          row,
          status: hub.status("target"),
          generation: hub.workspaceGeneration(),
          list: yield* listPeerThreads(projectId, () => false),
          last: yield* Events.lastTurnOf("target"),
          open: yield* Events.openTurns(),
          handoff: handoffTurnsFromEvents(yield* stored("target")),
          preview: handoffTurnsFromEvents(yield* latestPeerEvents("target")),
        };
      });
      const before = yield* facts;
      yield* Effect.sleep(5);
      yield* notePeerAsked(hub, "from", asked);
      return { before, after: yield* facts, events: yield* stored("target"), asker: yield* stored("from") };
    }),
  );
  expect(r.after).toEqual(r.before);
  expect(r.before.handoff).toEqual([{ user: "Do three things", reply: "Did two." }]);
  expect(r.events.at(-1)).toMatchObject({
    turnId: "u1",
    body: { type: "peer-asked", threadId: "from", title: "Chat from", agent: "claude", question: "Done?", answer: "Two of three.", answeredBy: "codex" },
  });
  expect(r.events).toHaveLength(4);
  expect(r.asker).toEqual([]);
});

test("in a running turn the note stays out of the reply; a chat with no turn, or an asker that is gone, leaves none", async () => {
  const r = await boot((hub) =>
    Effect.gen(function* () {
      yield* notePeerAsked(hub, "from", asked);
      const empty = yield* stored("target");
      yield* hub.appendAll("target", "u1", [user("Go"), { type: "turn-started", agent: "codex", model: "default", permissionMode: "auto" } as EventBody, says("Half a ")]);
      yield* notePeerAsked(hub, "from", { ...asked, question: "q".repeat(9_000), answer: "a".repeat(20_000), incomplete: "cut" });
      yield* hub.append("target", "u1", says("sentence."));
      yield* notePeerAsked(hub, "nobody", asked);
      return { empty, events: yield* stored("target"), open: yield* Events.openTurns() };
    }),
  );
  expect(r.empty).toEqual([]);
  expect(handoffTurnsFromEvents(r.events)).toEqual([{ user: "Go", reply: "Half a sentence." }]);
  expect(r.open.map((t) => t.turnId)).toEqual(["u1"]);
  const notes = r.events.flatMap((e) => (e.body.type === "peer-asked" ? [e.body] : []));
  expect(notes).toHaveLength(1);
  expect(notes[0]!.question).toHaveLength(PEER_ASKED_QUESTION_MAX);
  expect(notes[0]!.answer).toHaveLength(PEER_ASKED_ANSWER_MAX);
  expect(notes[0]!.incomplete).toBe("cut");
});

const remote = (isOwner?: boolean) => ({ accountId: "acc", deviceId: "dev", name: "Ada", ...(isOwner === undefined ? {} : { isOwner }) }) as unknown as RemoteCaller;

test("a guest sees which key was used, and nothing of what it asked or answered", async () => {
  const use = (id: string): EventBody[] => [
    { type: "tool-call", toolCallId: id, name: "mcp__aftermath-bot__use_key", input: { key: "Stripe", path: "/v1/customers/cus_9" } },
    { type: "tool-result", toolCallId: id, output: "200 ada@example.com", isError: false },
  ];
  const [all, late, owner] = await boot((hub) =>
    Effect.gen(function* () {
      yield* hub.appendAll("target", "u1", [user("Go"), { type: "turn-started", agent: "codex", model: "default", permissionMode: "auto" } as EventBody, use("k1")[0]!]);
      const seq = (yield* stored("target")).at(-1)!.seq;
      yield* hub.appendAll("target", "u1", [use("k1")[1]!, { type: "tool-call", toolCallId: "r", name: "Read", input: { file_path: "a.ts" } }, { type: "tool-result", toolCallId: "r", output: "code", isError: false }, { type: "notice", text: "end" }]);
      const calls = yield* Events.callsOfTool("target", "mcp__aftermath-bot__use_key");
      const read = (caller: RemoteCaller | undefined, after: number) => threadEventsFor(caller, hub.subscribe("target", after), calls).pipe(Stream.takeUntil((e) => e.body.type === "notice"), Stream.runCollect, Effect.map((e) => JSON.stringify([...e])));
      return [yield* read(remote(false), 0), yield* read(remote(false), seq), yield* read(remote(true), 0)] as const;
    }),
  );
  for (const guest of [all, late]) {
    expect(guest).not.toMatch(/cus_9|ada@example/);
    expect(guest).toContain("code");
  }
  expect(all).toContain("Stripe");
  expect(owner).toMatch(/cus_9.*ada@example/);
});

test("a guest gets the note neither in the history nor live; the owner's windows get both", async () => {
  const seen = await boot((hub) =>
    Effect.gen(function* () {
      yield* finished(hub);
      yield* notePeerAsked(hub, "from", asked);
      const read = (caller: RemoteCaller | undefined) =>
        Effect.gen(function* () {
          const got: ThreadEvent[] = [];
          const fiber = yield* Effect.forkChild(
            threadEventsFor(caller, hub.subscribe("target", 0)).pipe(
              Stream.tap((e) => Effect.sync(() => got.push(e))),
              Stream.takeUntil((e) => e.body.type === "notice"),
              Stream.runDrain,
            ),
          );
          while (got.length < 3) yield* Effect.sleep(1);
          return { got, fiber };
        });
      const readers = yield* Effect.forEach([undefined, remote(true), remote(false), remote()], read);
      yield* notePeerAsked(hub, "from", { ...asked, question: "And now?" });
      yield* hub.append("target", "u1", { type: "notice", text: "end" });
      yield* Effect.forEach(readers, (r) => Fiber.join(r.fiber));
      return readers.map((r) => r.got);
    }),
  );
  expect(seen.map((events) => events.filter((e) => e.body.type === "peer-asked").length)).toEqual([2, 2, 0, 0]);
  for (const guest of seen.slice(2)) {
    expect(JSON.stringify(guest)).not.toMatch(/Chat from|Two of three|And now/);
    expect(guest.at(-1)?.body).toEqual({ type: "notice", text: "end" });
  }
});

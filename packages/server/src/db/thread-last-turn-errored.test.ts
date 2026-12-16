import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { toThread } from "../chat/chat-service.js";
import { dbLayer } from "./client.js";
import * as Projects from "./projects.js";
import * as Threads from "./threads.js";

/**
 * The sidebar's ⊗ for a chat whose last turn ended without a reply because of an error
 * (2026-12-15: a message got no answer and nothing said so). Mirrors the chat's `turnEndMarker`.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const run = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "last-turn-errored-"));
  dirs.push(dir);
  return Effect.runPromise(body.pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie));
};

type Body = { readonly type: string } & Record<string, unknown>;

/** A thread whose turns hold these events, in order; its row's `lastTurnErrored`. */
const erroredAfter = (turns: ReadonlyArray<ReadonlyArray<Body>>): Promise<boolean | undefined> =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const project = yield* Projects.insertOrGet({ name: "p", path: "/tmp/p" });
      yield* Threads.insert({ id: "t", projectId: project.id, title: "t", agent: "claude", model: "m", permissionMode: "ask", accountId: "claude-default" });
      let seq = 0;
      for (const [i, bodies] of turns.entries()) {
        for (const body of bodies) {
          seq += 1;
          yield* sql`INSERT INTO messages (thread_id, seq, turn_id, type, body, at)
            VALUES ('t', ${seq}, ${`turn-${i}`}, ${body.type}, ${JSON.stringify(body)}, '2026-12-15T17:00:00Z')`;
        }
      }
      return Option.getOrThrow(yield* Threads.get("t")).lastTurnErrored;
    }),
  );

const ask = (text = "Sidebar'i böyle tabli yapıya çevir."): Body => ({ type: "user-message", text });
const reply: Body = { type: "text-delta", partId: "p", text: "Done." };

test("a thread with no ended turn is not errored", async () => {
  expect(await erroredAfter([])).toBeUndefined();
});

test("a turn that replied is not errored", async () => {
  expect(await erroredAfter([[ask(), reply, { type: "turn-completed" }]])).toBeUndefined();
});

test("a failed turn is errored", async () => {
  expect(await erroredAfter([[ask(), { type: "turn-failed", message: "API Error: 500" }]])).toBe(true);
});

test("a turn that completed with nothing from the agent is errored (the owner's screenshot)", async () => {
  expect(await erroredAfter([[ask(), { type: "reasoning-delta", partId: "r", text: "hm" }, { type: "turn-completed" }]])).toBe(true);
});

test("a turn whose only text is the CLI's no-response line, or blank, is errored (as the chat's marker)", async () => {
  // Deltas can split the line: the whole part is compared.
  const noResponse = [
    { type: "text-delta", partId: "p", text: "No response " },
    { type: "text-delta", partId: "p", text: "requested.\n" },
  ];
  expect(await erroredAfter([[ask(), ...noResponse, { type: "turn-completed" }]])).toBe(true);
  expect(await erroredAfter([[ask(), { type: "text-delta", partId: "p", text: "  \n" }, { type: "turn-completed" }]])).toBe(true);
  // Another part with real text is a reply.
  expect(
    await erroredAfter([[ask(), ...noResponse, { type: "text-delta", partId: "q", text: "Done." }, { type: "turn-completed" }]]),
  ).toBeUndefined();
});

test("a message with attachments only that completed with nothing is errored", async () => {
  const attachments = [{ id: "a", name: "shot.png", mime: "image/png", size: 1 }];
  expect(await erroredAfter([[{ type: "user-message", text: "", attachments }, { type: "turn-completed" }]])).toBe(true);
});

test("a slash command or an unprompted turn that completed with nothing is not errored", async () => {
  expect(await erroredAfter([[ask("/clear"), { type: "turn-completed" }]])).toBeUndefined();
  expect(await erroredAfter([[ask(""), { type: "turn-completed" }]])).toBeUndefined();
});

test("a restart or the watchdog cutting the turn is errored; the owner's Stop is not", async () => {
  expect(await erroredAfter([[ask(), { type: "turn-interrupted", reason: "app-restart" }]])).toBe(true);
  expect(await erroredAfter([[ask(), { type: "turn-interrupted", reason: "watchdog-idle" }]])).toBe(true);
  expect(await erroredAfter([[ask(), { type: "turn-interrupted", reason: "user" }]])).toBeUndefined();
});

test("only the last ended turn counts: a retry that replied clears it", async () => {
  expect(
    await erroredAfter([
      [ask(), { type: "turn-failed", message: "boom" }],
      [ask(), reply, { type: "turn-completed" }],
    ]),
  ).toBeUndefined();
});

test("a running thread shows its spinner, never the previous turn's ⊗", async () => {
  const row = { id: "t", lastTurnErrored: true } as unknown as Threads.ThreadRow;
  expect(toThread(row, "idle", false).lastTurnErrored).toBe(true);
  expect("lastTurnErrored" in toThread(row, "running", false)).toBe(false);
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { followUpsWrite } from "../kanban/follow-ups.js";
import { harnessFailureWrite } from "../kanban/harness-write.js";
import * as CardComments from "./card-comments.js";
import * as Cards from "./cards.js";
import { dbLayer } from "./client.js";
import { migrations } from "./migrations.js";
import * as Projects from "./projects.js";
import * as Threads from "./threads.js";

/** 0101: which cards must run sandboxed, and that a card made from their text must too. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const AGENT = { agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" } as const;
const boot = (body: (projectId: string) => Effect.Effect<void, unknown, SqlClient.SqlClient>) => {
  const dir = mkdtempSync(join(tmpdir(), "keep-sandboxed-"));
  dirs.push(dir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      yield* body(project.id);
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};
let rank = 0;
const add = (projectId: string, id: string, createdBy?: string) =>
  Cards.insert({
    id,
    projectId,
    column: "in_progress",
    rank: `a${rank++}`,
    title: id,
    description: "",
    ...AGENT,
    ...(createdBy === undefined ? {} : { createdBy: { runId: null, threadId: createdBy, agent: "claude" } }),
  });

test("confined: marked, written by a non-owner, sandboxed itself, or made by a sandboxed thread", () =>
  boot((projectId) =>
    Effect.gen(function* () {
      for (const [id, sandbox] of [["t-on", "on"], ["t-off", "off"]] as const) yield* Threads.insert({ id, projectId, title: id, ...AGENT, sandbox });
      yield* add(projectId, "plain");
      yield* add(projectId, "marked");
      yield* Cards.keepSandboxed("marked");
      yield* add(projectId, "guest");
      yield* Cards.setNonOwnerAuthor("guest", "acc");
      yield* add(projectId, "ran-on");
      yield* Cards.setThread("ran-on", "t-on");
      yield* add(projectId, "ran-off");
      yield* Cards.setThread("ran-off", "t-off");
      yield* add(projectId, "by-on", "t-on");
      yield* add(projectId, "by-off", "t-off");
      const out: Record<string, readonly [boolean, boolean]> = {};
      for (const id of ["plain", "marked", "guest", "ran-on", "ran-off", "by-on", "by-off", "gone"]) {
        out[id] = [yield* Cards.mustSandbox(id), yield* Cards.anyConfined([id])];
      }
      expect(out).toEqual({
        plain: [false, false],
        marked: [true, true],
        guest: [true, true],
        "ran-on": [false, true],
        "ran-off": [false, false],
        "by-on": [false, true],
        "by-off": [false, false],
        gone: [false, true],
      });
      expect(yield* Cards.anyConfined(["plain", "marked"])).toBe(true);
    }),
  ));

test("a follow-up card and a harness card are as confined as the card they come from", () =>
  boot((projectId) =>
    Effect.gen(function* () {
      const write = (id: string, text: string) =>
        Effect.gen(function* () {
          const card = Option.getOrThrow(yield* Cards.get(id));
          return (yield* followUpsWrite(card, [{ severity: "nit", text }]))!;
        });
      yield* add(projectId, "free");
      yield* add(projectId, "guest");
      yield* Cards.setNonOwnerAuthor("guest", "acc");
      const free = yield* write("free", "ONE");
      expect(yield* Cards.mustSandbox(free)).toBe(false);
      expect(yield* Cards.mustSandbox(yield* write("guest", "TWO"))).toBe(true);
      // Its own follow-up card gets a second section once the card itself is confined.
      yield* Cards.keepSandboxed("free");
      expect(yield* write("free", "THREE")).toBe(free);
      expect(yield* Cards.mustSandbox(free)).toBe(true);

      let harnessCard: string | null = null;
      for (let i = 0; i < 2; i++) {
        const card = Option.getOrThrow(yield* Cards.get("guest"));
        harnessCard = (yield* harnessFailureWrite(card, { origin: "harness", where: "x", reason: "sandbox-denied", detail: "d", retried: true })).harnessCardId;
      }
      expect(harnessCard).not.toBeNull();
      expect(yield* Cards.mustSandbox(harnessCard!)).toBe(true);
    }),
  ));

test("0101 marks the cards a remote person's comment reaches and those a sandboxed thread made, keeps the rest, and runs twice", () =>
  boot((projectId) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const id of ["asked", "chatted", "owner"]) yield* add(projectId, id);
      const comment = (cardId: string, kind: "person" | "owner", mentions: ReadonlyArray<string>) =>
        CardComments.insert({ id: `c-${cardId}`, cardId, parentId: null, author: kind === "person" ? { kind, name: "G" } : { kind }, body: "b", commitSha: null, commitSubject: null, mentions, at: "2026-12-01" });
      yield* comment("asked", "person", ["agent"]);
      yield* comment("chatted", "person", []);
      yield* comment("owner", "owner", ["agent"]);
      for (const [id, sandbox] of [["m-on", "on"], ["m-off", "off"]] as const) yield* Threads.insert({ id, projectId, title: id, ...AGENT, sandbox });
      yield* add(projectId, "made-on", "m-on");
      yield* add(projectId, "made-off", "m-off");
      yield* sql`ALTER TABLE cards DROP COLUMN keep_sandboxed`;
      yield* migrations["0101_card_keep_sandboxed"];
      yield* migrations["0101_card_keep_sandboxed"];
      const marked: string[] = [];
      for (const id of ["asked", "chatted", "owner", "made-on", "made-off"]) if (yield* Cards.mustSandbox(id)) marked.push(id);
      expect(marked).toEqual(["asked", "made-on"]);
    }),
  ));

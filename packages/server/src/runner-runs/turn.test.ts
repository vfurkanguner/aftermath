import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, ManagedRuntime, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import type { AccountServiceShape } from "../accounts/account-service.js";
import type { ChatServiceShape, TurnPromptOptions, TurnPromptProvider } from "../chat/chat-service.js";
import { turnPromptAndInput } from "../chat/turn-prompt.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { makeRunnerTurn, registerRunnerTools } from "./turn.js";

/*
 * AFT-630 (review): a runner's turn for another Mac's card run gets the card-turn profile there
 * (the allowlisted env, rule files guarded, questions and approvals refused instead of waiting for
 * an owner who never sees the hidden chat): its chat is made unattended, sandboxed and hidden.
 */

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

test("the runner's chat is created unattended, sandboxed (not an owner chat) and hidden, on the card thread's agent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "runner-turn-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const rt = ManagedRuntime.make(Layer.fresh(dbLayer(dir)));
  closers.push(() => rt.dispose());
  const sql = await rt.runPromise(Effect.service(SqlClient.SqlClient));
  const project = await rt.runPromise(Projects.insertOrGet({ name: "p", path: dir }));
  const created: Parameters<ChatServiceShape["createThreadInternal"]>[0][] = [];
  const chat = {
    getAgents: () => [{ id: "claude", models: [{ id: "claude-opus" }] }],
    createThreadInternal: (p: Parameters<ChatServiceShape["createThreadInternal"]>[0]) =>
      Effect.sync(() => {
        created.push(p);
        return { id: "runner-thread-1" };
      }),
    subscribeThread: () =>
      Effect.succeed(Stream.make({ threadId: "runner-thread-1", seq: 1, turnId: "t1", at: "x", body: { type: "turn-completed" } })),
    sendFromBoard: () => Effect.succeed({ turnId: "t1" }),
  } as unknown as ChatServiceShape;
  const accounts = { defaultFor: () => Effect.succeed({ id: "acc-runner", status: "ok" }) } as unknown as AccountServiceShape;
  const turn = makeRunnerTurn({ chat, accounts, sql });
  const out = await Effect.runPromise(
    turn({
      worktreePath: join(dir, "wt"),
      prompt: "Do the card",
      title: "Card",
      cardKey: "AFT-1",
      column: "implement",
      sandboxed: false,
      agent: "claude",
      model: "claude-opus",
      systemPromptAppend: null,
      disallowedTools: [],
      emit: () => undefined,
      tools: [],
      projectId: project.id,
      root: dir,
      branch: "aftermath/rr-run-1",
      baseSha: "a".repeat(40),
    }),
  );
  expect(out).toEqual({ outcome: "completed", message: null });
  expect(created).toHaveLength(1);
  expect(created[0]).toMatchObject({ unattended: true, ownerChat: false, hidden: true, agent: "claude", model: "claude-opus", accountId: "acc-runner" });
});

// Review of AFT-630: a runner's chat is no card thread there, yet its turn is a card's run: it gets
// the board-run scoping (AFT-612: the project's setup and allowed plugins, never the runner
// account's own hooks and plugins), through the `boardRun` its turn prompt says.
test("the runner's card turn is a board run: its turn prompt says boardRun, and the merged prompt keeps it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "runner-turn-board-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const rt = ManagedRuntime.make(Layer.fresh(dbLayer(dir)));
  closers.push(() => rt.dispose());
  const sql = await rt.runPromise(Effect.service(SqlClient.SqlClient));
  const project = await rt.runPromise(Projects.insertOrGet({ name: "p", path: dir }));
  const providers: TurnPromptProvider[] = [];
  let seen: TurnPromptOptions | null = null;
  const chat = {
    getAgents: () => [{ id: "claude", models: [{ id: "claude-opus" }] }],
    addTurnTools: () => undefined,
    addTurnPrompt: (p: TurnPromptProvider) => void providers.push(p),
    createThreadInternal: () => Effect.succeed({ id: "runner-thread-2" }),
    subscribeThread: () =>
      Effect.succeed(Stream.make({ threadId: "runner-thread-2", seq: 1, turnId: "t2", at: "x", body: { type: "turn-completed" } })),
    // The turn starts while the run is live: what the chat service reads for it then.
    sendFromBoard: () =>
      turnPromptAndInput({
        turn: { threadId: "runner-thread-2", turnId: "t2", projectId: project.id },
        unprompted: false,
        input: { text: "Do the card", attachments: [] } as never,
        providers,
        jobs: { turnNote: () => Effect.succeed(null) },
        log: () => Effect.void,
      }).pipe(Effect.map((p) => ((seen = p.prompt), { turnId: "t2" }))),
  } as unknown as ChatServiceShape;
  registerRunnerTools(chat);
  const accounts = { defaultFor: () => Effect.succeed({ id: "acc-runner", status: "ok" }) } as unknown as AccountServiceShape;
  await Effect.runPromise(
    makeRunnerTurn({ chat, accounts, sql })({
      worktreePath: join(dir, "wt"),
      prompt: "Do the card",
      title: "Card",
      cardKey: "AFT-1",
      column: "implement",
      sandboxed: false,
      agent: "claude",
      model: "claude-opus",
      systemPromptAppend: null,
      disallowedTools: [],
      emit: () => undefined,
      tools: [],
      projectId: project.id,
      root: dir,
      branch: "aftermath/rr-run-2",
      baseSha: "a".repeat(40),
    }),
  );
  expect(seen).toMatchObject({ boardRun: true });
});

test("a thread inserted unattended with no scheduled task reads back unattended (the chat's card-turn profile)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "runner-turn-db-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const rt = ManagedRuntime.make(Layer.fresh(dbLayer(dir)));
  closers.push(() => rt.dispose());
  const project = await rt.runPromise(Projects.insertOrGet({ name: "p", path: dir }));
  const base = { projectId: project.id, title: "t", agent: "claude" as const, model: "m", permissionMode: "auto" as const, accountId: "a" };
  await rt.runPromise(Threads.insert({ ...base, id: "unattended-1", unattended: true }));
  await rt.runPromise(Threads.insert({ ...base, id: "ordinary-1" }));
  expect(await rt.runPromise(Threads.unattendedOf("unattended-1"))).toEqual({ unattended: true, maxTurns: null });
  expect(await rt.runPromise(Threads.unattendedOf("ordinary-1"))).toEqual({ unattended: false, maxTurns: null });
});

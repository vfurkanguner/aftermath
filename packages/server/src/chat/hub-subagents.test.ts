import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterAll, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import { ThreadHub, threadHubLayer } from "./hub.js";

const dataDir = mkdtempSync(join(tmpdir(), "aftermath-hub-subagents-"));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const run = <A>(f: (hub: ThreadHub["Service"]) => Effect.Effect<A>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* f(yield* ThreadHub);
    }).pipe(Effect.provide(threadHubLayer.pipe(Layer.provideMerge(dbLayer(dataDir))))),
  );

test("a turn's subagents run, end and are cleared when the thread goes idle", async () => {
  const seen = await run((hub) =>
    Effect.gen(function* () {
      const t = "thread-1";
      const snapshots: unknown[] = [];
      yield* hub.setStatus(t, "running");
      yield* hub.noteSubagent(t, { type: "tool-call", toolCallId: "a1", name: "Agent", input: { description: "  Find   the bug " } });
      yield* hub.noteSubagent(t, { type: "tool-call", toolCallId: "b1", name: "Bash", input: { command: "ls" } });
      // A subagent's own call (it names a parent) is not a run of the turn's.
      yield* hub.noteSubagent(t, { type: "tool-call", toolCallId: "a2", name: "Agent", input: {}, parentToolCallId: "a1" });
      yield* hub.noteSubagent(t, { type: "tool-call", toolCallId: "c1", name: "Task", input: { prompt: "x" } });
      snapshots.push(hub.subagents(t));
      yield* hub.noteSubagent(t, { type: "tool-result", toolCallId: "a1", output: "ok", isError: false });
      yield* hub.noteSubagent(t, { type: "tool-result", toolCallId: "c1", output: "no", isError: true });
      snapshots.push(hub.subagents(t));
      yield* hub.setStatus(t, "idle");
      snapshots.push(hub.subagents(t));
      return snapshots;
    }),
  );
  expect(seen).toEqual([
    [
      { id: "a1", description: "Find the bug", state: "running" },
      { id: "c1", description: "Subagent", state: "running" },
    ],
    [
      { id: "a1", description: "Find the bug", state: "done" },
      { id: "c1", description: "Subagent", state: "failed" },
    ],
    [],
  ]);
});

const signal = (
  toolCallId: string,
  state: "running" | "done" | "failed",
  background: boolean,
  taskId = `task-${toolCallId}`,
  description = "",
) => ({ type: "subagent" as const, toolCallId, taskId, description, state, background });

test("a background subagent outlives its launch result and the idle thread, and ends on its real end", async () => {
  const seen = await run((hub) =>
    Effect.gen(function* () {
      const t = "thread-bg";
      const snapshots: unknown[] = [];
      yield* hub.setStatus(t, "running");
      yield* hub.noteSubagent(t, {
        type: "tool-call",
        toolCallId: "bg1",
        name: "Agent",
        input: { description: "Review the diff", run_in_background: true },
      });
      // The agent's own word that it runs in the background (the Agent tool's default).
      yield* hub.noteSubagent(t, {
        type: "tool-call",
        toolCallId: "bg2",
        name: "Agent",
        input: { description: "Check the tests" },
      });
      yield* hub.noteSubagent(t, signal("bg2", "running", true));
      // The agent registers each task before the launch result comes back.
      yield* hub.noteSubagent(t, signal("bg1", "running", true));
      // Their launch results come back at once.
      yield* hub.noteSubagent(t, { type: "tool-result", toolCallId: "bg1", output: "Async agent launched", isError: false });
      yield* hub.noteSubagent(t, { type: "tool-result", toolCallId: "bg2", output: "Async agent launched", isError: false });
      snapshots.push(hub.subagents(t));
      yield* hub.setStatus(t, "idle");
      snapshots.push(hub.subagents(t));
      // Their real ends arrive between turns.
      yield* hub.noteSubagent(t, signal("bg1", "done", true));
      yield* hub.noteSubagent(t, signal("bg2", "failed", true));
      snapshots.push(hub.subagents(t));
      // A late launch result or a repeated end changes nothing.
      yield* hub.noteSubagent(t, signal("bg1", "failed", true));
      snapshots.push(hub.subagents(t));
      // The next turn's start drops the ended lines.
      yield* hub.setStatus(t, "running");
      snapshots.push(hub.subagents(t));
      return snapshots;
    }),
  );
  const running = [
    { id: "bg1", description: "Review the diff", state: "running" },
    { id: "bg2", description: "Check the tests", state: "running" },
  ];
  const ended = [
    { id: "bg1", description: "Review the diff", state: "done" },
    { id: "bg2", description: "Check the tests", state: "failed" },
  ];
  expect(seen).toEqual([running, running, ended, ended, []]);
});

test("a foreground subagent moved to the background keeps running past its result", async () => {
  const seen = await run((hub) =>
    Effect.gen(function* () {
      const t = "thread-moved";
      yield* hub.setStatus(t, "running");
      yield* hub.noteSubagent(t, { type: "tool-call", toolCallId: "f1", name: "Agent", input: { description: "Long job" } });
      yield* hub.noteSubagent(t, signal("f1", "running", false));
      yield* hub.noteSubagent(t, signal("f1", "running", true));
      yield* hub.noteSubagent(t, { type: "tool-result", toolCallId: "f1", output: "running in the background", isError: false });
      yield* hub.setStatus(t, "idle");
      return hub.subagents(t);
    }),
  );
  expect(seen).toEqual([{ id: "f1", description: "Long job", state: "running" }]);
});

test("a subagent resumed with SendMessage shows as running again", async () => {
  const seen = await run((hub) =>
    Effect.gen(function* () {
      const t = "thread-resume";
      const snapshots: unknown[] = [];
      yield* hub.setStatus(t, "running");
      yield* hub.noteSubagent(t, { type: "tool-call", toolCallId: "r1", name: "Agent", input: { description: "Draft it", run_in_background: true } });
      yield* hub.noteSubagent(t, signal("r1", "running", true, "task-r"));
      yield* hub.noteSubagent(t, signal("r1", "done", true, "task-r"));
      snapshots.push(hub.subagents(t));
      // Resumed while its ended line is still listed: the same line runs again.
      yield* hub.noteSubagent(t, { type: "tool-call", toolCallId: "send1", name: "SendMessage", input: { to: "task-r", message: "go on" } });
      yield* hub.noteSubagent(t, signal("r1", "running", true, "task-r"));
      snapshots.push(hub.subagents(t));
      yield* hub.noteSubagent(t, signal("r1", "done", true, "task-r"));
      yield* hub.setStatus(t, "idle");
      snapshots.push(hub.subagents(t));
      // Resumed after its line was dropped, in a later turn (or a later process): it comes back.
      yield* hub.setStatus(t, "running");
      yield* hub.noteSubagent(t, signal("send2", "running", true, "task-r", "Draft it"));
      snapshots.push(hub.subagents(t));
      yield* hub.setStatus(t, "idle");
      snapshots.push(hub.subagents(t));
      return snapshots;
    }),
  );
  expect(seen).toEqual([
    [{ id: "r1", description: "Draft it", state: "done" }],
    [{ id: "r1", description: "Draft it", state: "running" }],
    [],
    [{ id: "send2", description: "Draft it", state: "running" }],
    [{ id: "send2", description: "Draft it", state: "running" }],
  ]);
});

test("a foreground subagent's line stays while its turn waits for an approval", async () => {
  const seen = await run((hub) =>
    Effect.gen(function* () {
      const t = "thread-approval";
      const snapshots: unknown[] = [];
      yield* hub.setStatus(t, "running");
      yield* hub.noteSubagent(t, { type: "tool-call", toolCallId: "fg1", name: "Agent", input: { description: "Fix it" } });
      yield* hub.noteSubagent(t, signal("fg1", "running", false));
      // The subagent asks to run Bash: the turn waits for the owner, then goes on.
      yield* hub.setStatus(t, "awaiting-approval");
      snapshots.push(hub.subagents(t));
      yield* hub.setStatus(t, "running");
      snapshots.push(hub.subagents(t));
      yield* hub.noteSubagent(t, { type: "tool-result", toolCallId: "fg1", output: "fixed", isError: false });
      snapshots.push(hub.subagents(t));
      yield* hub.setStatus(t, "idle");
      snapshots.push(hub.subagents(t));
      return snapshots;
    }),
  );
  const line = { id: "fg1", description: "Fix it" };
  expect(seen).toEqual([
    [{ ...line, state: "running" }],
    [{ ...line, state: "running" }],
    [{ ...line, state: "done" }],
    [],
  ]);
});

test("a background launch that failed or never started a task ends its line", async () => {
  const seen = await run((hub) =>
    Effect.gen(function* () {
      const t = "thread-denied";
      yield* hub.setStatus(t, "running");
      const launch = (id: string) =>
        hub.noteSubagent(t, { type: "tool-call", toolCallId: id, name: "Agent", input: { description: id, run_in_background: true } });
      // Denied at the approval gate (or refused by a hook, or bad input): an error result.
      yield* launch("denied");
      yield* hub.noteSubagent(t, { type: "tool-result", toolCallId: "denied", output: "The user denied this action.", isError: true });
      // A task had started, but the launch still came back as an error.
      yield* launch("errored");
      yield* hub.noteSubagent(t, signal("errored", "running", true));
      yield* hub.noteSubagent(t, { type: "tool-result", toolCallId: "errored", output: "failed", isError: true });
      // A launch result with no task ever seen: nothing runs.
      yield* launch("taskless");
      yield* hub.noteSubagent(t, { type: "tool-result", toolCallId: "taskless", output: "ok", isError: false });
      const during = hub.subagents(t);
      yield* hub.setStatus(t, "idle");
      return { during, after: hub.subagents(t) };
    }),
  );
  expect(seen.during).toEqual([
    { id: "denied", description: "denied", state: "failed" },
    { id: "errored", description: "errored", state: "failed" },
    { id: "taskless", description: "taskless", state: "done" },
  ]);
  // None of them spins past the turn.
  expect(seen.after).toEqual([]);
});

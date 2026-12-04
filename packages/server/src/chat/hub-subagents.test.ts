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

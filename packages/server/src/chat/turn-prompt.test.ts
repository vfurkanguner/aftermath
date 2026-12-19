import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import { makeBackgroundJobs } from "./background-jobs.js";
import { RUN_JOB_GUIDANCE } from "./board-jobs.js";
import { turnPromptAndInput } from "./turn-prompt.js";

/*
 * AFT-603: the cut-jobs note reaches the agent on the turn's message, never in its system prompt
 * (part of the adapter's session key: a note there swapped the session and cut its work), and an
 * unprompted turn leaves it untold for the next message.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const bash = (id: string, command: string): AgentEvent => ({
  type: "tool-call",
  toolCallId: id,
  name: "Bash",
  input: { command, run_in_background: true },
});

test("AFT-603: after a cut, the turn's system prompt is unchanged and its message carries the note; an unprompted turn leaves it untold", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aft603-"));
  dirs.push(dir);
  await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      const jobs = makeBackgroundJobs({
        withDb: Effect.provideContext(db),
        chatLine: () => Effect.void,
        notify: () => Effect.void,
        changed: Effect.void,
        log: () => Effect.void,
        now: () => Date.parse("2026-12-19T10:00:00Z"),
      });
      const providers = [() => Effect.succeed({ systemPromptAppend: "Board guidance." })];
      const prepare = (unprompted: boolean, text: string) =>
        turnPromptAndInput({
          turn: { threadId: "t1", turnId: "turn", projectId: "p1" },
          unprompted,
          input: { text, attachments: [] },
          providers,
          jobs,
          log: () => Effect.void,
        });

      const before = yield* prepare(false, "hello");
      expect(before.prompt.systemPromptAppend).toBe(`${RUN_JOB_GUIDANCE}\n\nBoard guidance.`);
      expect(before.input.text).toBe("hello");

      // A background shell is cut when the session ends.
      yield* jobs.observe("t1", bash("b1", "pnpm build"));
      yield* jobs.shell("t1", { toolCallId: "b1", taskId: "s1", state: "running" });
      yield* jobs.sessionEnded("t1");

      // An unprompted turn sends no message: the note waits.
      const unprompted = yield* prepare(true, "");
      expect(unprompted.prompt).toEqual(before.prompt);
      expect(unprompted.input.text).toBe("");

      // The next message carries it; the system prompt (the session key) stays as it was.
      const noted = yield* prepare(false, "go on");
      expect(noted.prompt).toEqual(before.prompt);
      expect(noted.input.text.startsWith("Aftermath note: background jobs from an earlier session")).toBe(true);
      expect(noted.input.text).toContain("`pnpm build`");
      expect(noted.input.text.endsWith("\n\ngo on")).toBe(true);

      // Told once.
      const after = yield* prepare(false, "thanks");
      expect(after.prompt).toEqual(before.prompt);
      expect(after.input.text).toBe("thanks");
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_ENV_ALLOW_KEY_PREFIX, AGENT_ENV_ALLOW_MAX } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Settings from "../db/settings.js";
import { agentEnvAllowKey, readAgentEnvAllow, writeAgentEnvAllow } from "./agent-env-allow.js";

/** C0-7 follow-up: the project's `agentEnvAllow` setting behind the settings RPCs. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const boot = <A, E>(body: Effect.Effect<A, E, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "agent-env-allow-"));
  dirs.push(dir);
  return Effect.runPromise(body.pipe(Effect.provide(dbLayer(dir)), Effect.scoped));
};

test("the key is the one the chat service reads", () => {
  expect(agentEnvAllowKey("p1")).toBe(`${AGENT_ENV_ALLOW_KEY_PREFIX}.p1`);
});

test("writes the canonical form, reads it back, and an empty value deletes the row", async () => {
  const result = await boot(
    Effect.gen(function* () {
      const none = yield* readAgentEnvAllow("p1");
      const written = yield* writeAgentEnvAllow("p1", " SHELL\nTERM,, SHELL ");
      const stored = yield* Settings.get(agentEnvAllowKey("p1"));
      const read = yield* readAgentEnvAllow("p1");
      const other = yield* readAgentEnvAllow("p2");
      const cleared = yield* writeAgentEnvAllow("p1", "  ");
      const afterClear = yield* Settings.get(agentEnvAllowKey("p1"));
      return { none, written, stored, read, other, cleared, afterClear };
    }),
  );
  expect(result.none).toEqual([]);
  expect(result.written).toEqual(["SHELL", "TERM"]);
  expect(Option.getOrNull(result.stored)).toBe("SHELL, TERM");
  expect(result.read).toEqual(["SHELL", "TERM"]);
  expect(result.other).toEqual([]);
  expect(result.cleared).toEqual([]);
  expect(Option.isNone(result.afterClear)).toBe(true);
});

test("an invalid name or too many names fails CardInvalid and writes nothing", async () => {
  const result = await boot(
    Effect.gen(function* () {
      yield* writeAgentEnvAllow("p1", "SHELL");
      const invalid = yield* writeAgentEnvAllow("p1", "TERM, XDG_*").pipe(Effect.flip);
      const tooMany = yield* writeAgentEnvAllow(
        "p1",
        Array.from({ length: AGENT_ENV_ALLOW_MAX + 1 }, (_, i) => `N${i}`).join(","),
      ).pipe(Effect.flip);
      const read = yield* readAgentEnvAllow("p1");
      return { invalid, tooMany, read };
    }),
  );
  expect(result.invalid).toMatchObject({ _tag: "CardInvalid", reason: "agent-env-allow" });
  expect(result.tooMany).toMatchObject({ _tag: "CardInvalid", reason: "agent-env-allow" });
  expect(result.read).toEqual(["SHELL"]);
});

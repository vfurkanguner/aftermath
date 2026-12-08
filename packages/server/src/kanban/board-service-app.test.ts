import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { AgentRegistry } from "../agents/registry.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import { TerminalService } from "../terminal/terminal-service.js";
import { BoardService, boardServiceLayer } from "./board-service.js";
import { KanbanEngine } from "./engine.js";

/*
 * Follow-ups E (Follow-ups B finding 4): the wiring from the owner's test settings to the engine.
 * A test run queued behind another run's App URL (`queued:app-url`) is re-keyed and promoted by
 * `engine.testAppChanged` (its pure parts: `refreshedAppKey`, `promotable`). Here: the board
 * service calls it whenever the App settings change, clearing them included, and only then.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const stub = <T>(overrides: Record<string, unknown> = {}): T =>
  new Proxy(overrides, {
    get: (target, key) => {
      if (key in target) return target[key as string];
      if (key === "then") return undefined;
      return () => Effect.void;
    },
  }) as T;

test("setTestSettings tells the engine when the App settings change (set, cleared), never otherwise", async () => {
  const dir = mkdtempSync(join(tmpdir(), "board-app-"));
  dirs.push(dir);
  mkdirSync(join(dir, "proj"));
  const calls: Array<readonly [string, { readonly url: string } | null]> = [];
  const engine = stub<KanbanEngine["Service"]>({
    testAppChanged: (projectId: string, app: { readonly url: string } | null) => Effect.sync(() => void calls.push([projectId, app])),
  });
  const deps = Layer.mergeAll(
    Layer.succeed(KanbanEngine, engine),
    Layer.succeed(ChatService, stub<ChatService["Service"]>()),
    Layer.succeed(ThreadHub, stub<ThreadHub["Service"]>()),
    Layer.succeed(AgentRegistry, stub<AgentRegistry["Service"]>()),
    Layer.succeed(AccountService, stub<AccountService["Service"]>()),
    Layer.succeed(TerminalService, stub<TerminalService["Service"]>()),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      const board = yield* Effect.gen(function* () {
        return yield* BoardService;
      }).pipe(Effect.provide(boardServiceLayer().pipe(Layer.provide(deps))));
      const set = (p: { appStartCommand?: string; appUrl?: string; e2eCommand?: string }) =>
        board.setTestSettings({ projectId: project.id, ...p } as Parameters<typeof board.setTestSettings>[0]);
      yield* set({ appStartCommand: "npm run dev", appUrl: "http://localhost:5173" });
      expect(calls).toEqual([[project.id, { url: "http://localhost:5173" }]]);
      // Another field only: the App is as it was, nothing to tell.
      yield* set({ e2eCommand: "npx playwright test" });
      expect(calls).toHaveLength(1);
      // The owner clears the App settings: a run queued on the old URL is told there is none.
      yield* set({ appStartCommand: "", appUrl: "" });
      expect(calls).toEqual([
        [project.id, { url: "http://localhost:5173" }],
        [project.id, null],
      ]);
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppSettings, NOTIFY_DEFAULTS, type SHELL_TO_SERVER, type ShellEvent } from "@aftermath/contracts";
import { Effect, Layer, Queue, Stream } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import { SettingsService, type SettingsServiceShape } from "../settings/settings-service.js";
import { Notifier, notifierLayer } from "./notifier.js";
import { Presence, type PresenceShape } from "./presence.js";
import { ShellPort } from "./shell-port.js";

/** AFT-657: a menu bar click with the window closed reaches the page that opens next, and only once. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("a click made with no window waits for the next page", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notifier-held-"));
  dirs.push(dir);
  const presence = Layer.succeed(Presence, {
    report: () => Effect.void,
    drop: () => Effect.void,
    isVisible: () => false,
    narrowAccount: () => Effect.void,
    snapshot: () => [],
    changes: Stream.never,
    ticks: Stream.never,
    stats: () => ({ connections: 0 }),
  } satisfies PresenceShape);
  const settings = Layer.succeed(SettingsService, {
    get: () => ({ notify: NOTIFY_DEFAULTS }) as AppSettings,
    changes: Stream.never,
  } as unknown as SettingsServiceShape);
  await Effect.runPromise(
    Effect.gen(function* () {
      const messages = yield* Queue.unbounded<SHELL_TO_SERVER>();
      const shell = Layer.succeed(ShellPort, { connected: true, post: () => undefined, messages: Stream.fromQueue(messages) });
      const layer = notifierLayer({ events: Stream.never, accountName: () => undefined }).pipe(
        Layer.provide(Layer.mergeAll(shell, presence, settings, dbLayer(dir))),
      );
      yield* Effect.gen(function* () {
        const notifier = yield* Notifier;
        const oldPage: ShellEvent[] = [];
        const newPage: ShellEvent[] = [];
        const listen = (into: ShellEvent[]) => notifier.shellEvents.pipe(Stream.runForEach((e) => Effect.sync(() => into.push(e))), Effect.forkScoped);
        yield* listen(oldPage);
        yield* Effect.sleep("20 millis");
        const say = (m: SHELL_TO_SERVER) => Queue.offer(messages, m);
        // The closed window's page has not gone yet: the click is not its.
        yield* say({ type: "window-open", open: false });
        yield* say({ type: "open", target: { type: "new-chat" } });
        yield* Effect.sleep("50 millis");
        expect(oldPage).toEqual([]);
        yield* listen(newPage);
        yield* Effect.promise(() => expect.poll(() => newPage).toEqual([{ type: "new-chat" }]));
        // The new page already listens but its window is not announced yet.
        yield* say({ type: "open", target: { type: "open-settings" } });
        yield* say({ type: "window-open", open: true });
        yield* Effect.promise(() => expect.poll(() => newPage).toEqual([{ type: "new-chat" }, { type: "open-settings" }]));
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});

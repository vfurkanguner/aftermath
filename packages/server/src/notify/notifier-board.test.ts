import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppSettings, NOTIFY_DEFAULTS, type RemoteNotification, type SERVER_TO_SHELL } from "@aftermath/contracts";
import { Effect, Fiber, Layer, Stream } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import { SettingsService, type SettingsServiceShape } from "../settings/settings-service.js";
import type { BoardNotice } from "./board-notices.js";
import { NOTIFY_MAX_PER_WINDOW, Notifier, notifierLayer } from "./notifier.js";
import { Presence, type PresenceShape } from "./presence.js";
import { ShellPort } from "./shell-port.js";

/**
 * Follow-ups A (Needs you, finding 1): a board notice obeys the notifier's sliding window like a
 * turn's notification does. A burst (eight cards failing in one pass) shows the first ones and
 * folds the rest into the pending summary instead of eight separate notifications.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const notice = (i: number): BoardNotice => ({
  kind: "needs-you",
  projectId: "p-missing",
  cardId: `card-${i}`,
  threadId: null,
  title: `Card ${i}`,
  reason: "Run failed",
});

test("a burst of board notices folds past the window's limit into the summary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notifier-board-"));
  dirs.push(dir);
  const posted: SERVER_TO_SHELL[] = [];
  const shell = Layer.succeed(ShellPort, { connected: true, post: (m) => posted.push(m), messages: Stream.never });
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
  const layer = notifierLayer({ events: Stream.never, accountName: () => undefined }).pipe(
    Layer.provide(Layer.mergeAll(shell, presence, settings, dbLayer(dir))),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const notifier = yield* Notifier;
      for (let i = 0; i < 8; i += 1) yield* notifier.boardNotice(notice(i));
      const shown = posted.filter((m) => m.type === "notify");
      expect(shown).toHaveLength(NOTIFY_MAX_PER_WINDOW);
      // The rest wait for the summary: its timer is armed.
      expect(notifier.stats().timers).toBeGreaterThanOrEqual(1);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
});

test("AFT-636: headless host (port.connected === false) forwards board notices and reports to WatchRemoteNotifications subscribers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notifier-remote-"));
  dirs.push(dir);
  const posted: SERVER_TO_SHELL[] = [];
  const shell = Layer.succeed(ShellPort, { connected: false, post: (m) => posted.push(m), messages: Stream.never });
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
  const layer = notifierLayer({ events: Stream.never, accountName: () => undefined }).pipe(
    Layer.provide(Layer.mergeAll(shell, presence, settings, dbLayer(dir))),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const notifier = yield* Notifier;
      // Without any remote subscriber, a headless host drops notifications and holds 0 timers/targets.
      yield* notifier.boardNotice({ ...notice(0), threadId: "t0" });
      expect(posted).toHaveLength(0);
      expect(notifier.stats()).toEqual({ timers: 0, targets: 0 });

      // Once an owner remote window subscribes, board notices and reports stream with click targets.
      const received: RemoteNotification[] = [];
      const fiber = yield* notifier.remoteNotifications.pipe(
        Stream.take(2),
        Stream.runForEach((n) => Effect.sync(() => void received.push(n))),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Effect.yieldNow;
      yield* notifier.boardNotice({ ...notice(1), threadId: "thread-1" });
      yield* notifier.boardReport({ title: "Daily report", body: "3 merged" });
      yield* Fiber.join(fiber);

      expect(posted).toHaveLength(0);
      expect(received).toHaveLength(2);
      expect(received[0]).toMatchObject({
        projectId: "p-missing",
        threadId: "thread-1",
        cardId: "card-1",
      });
      expect(received[1]).toMatchObject({
        title: "Daily report",
        body: "3 merged",
        projectId: null,
        threadId: null,
        cardId: null,
      });
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
});

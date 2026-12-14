import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppSettings, NOTIFY_DEFAULTS, type SERVER_TO_SHELL } from "@aftermath/contracts";
import { Effect, Layer, Stream } from "effect";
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

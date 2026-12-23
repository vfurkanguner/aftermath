import { spawn } from "node:child_process";
import { Effect, Scope } from "effect";
import type { AppLaunch } from "../config.js";
import type { KanbanEngineShape } from "../kanban/engine.js";
import { childPath } from "../login-path.js";
import type { SettingsServiceShape } from "../settings/settings-service.js";
import { makeReleaseUpdater, type ReleaseUpdater, runCommand } from "./release-update.js";

/*
 * Release updates at server boot (packaged app only: the desktop hands over the launch facts). The
 * updater's deps from the board engine (live runs, the dispatcher hold), the merge queue (a merge in
 * flight) and the settings (the published state, the owner's "Restart to update").
 */

const log = (line: string) => console.error(`[server] ${line}`);

export const startReleaseUpdate = (p: {
  readonly launch: AppLaunch;
  readonly dataDir: string;
  readonly version: string;
  readonly board: KanbanEngineShape;
  readonly settings: SettingsServiceShape;
  readonly mergeInFlight: () => boolean;
  /** Chat turns going now (any thread, card or not): a restart would cut them off. */
  readonly chatTurns: () => number;
  /** AFT-657: the desktop's quit is real while the swap script runs, whatever still counts as running. */
  readonly swapping: (on: boolean) => void;
  readonly scope: Scope.Scope;
}): Effect.Effect<ReleaseUpdater> =>
  Effect.gen(function* () {
    const runQuiet = (effect: Effect.Effect<unknown, unknown>, what: string) =>
      Effect.runPromise(
        effect.pipe(
          Effect.asVoid,
          Effect.catchCause(() => Effect.sync(() => log(`release update: ${what} failed`))),
        ),
      );
    const updater = yield* Effect.sync(() =>
      makeReleaseUpdater({
        launch: p.launch,
        dataDir: p.dataDir,
        version: p.version,
        fetch: globalThis.fetch,
        run: runCommand,
        liveRuns: () => p.board.liveRunCount() + p.chatTurns(),
        mergeInFlight: p.mergeInFlight,
        holdDispatch: (on) => runQuiet(p.board.setDispatchHold(on), "dispatcher hold"),
        publish: (view) => {
          // Not installing (any more): the app stays, so a quit is the owner's again.
          if (view.state !== "installing") p.swapping(false);
          return runQuiet(p.settings.setReleaseUpdate(view), "status");
        },
        startSwap: (script) => {
          // Before the script starts: it quits the app.
          p.swapping(true);
          const child = spawn("/bin/bash", [script], { detached: true, stdio: "ignore", env: { ...process.env, PATH: childPath() } });
          child.on("error", (e) => log(`release update: swap script failed to start: ${e.message}`));
          child.unref();
        },
        log,
      }),
    );
    yield* Effect.sync(() => {
      p.settings.onInstallRelease(() => void updater.install());
      p.settings.onCheckRelease(() => void updater.check());
    });
    yield* p.settings.setReleaseUpdate(updater.view());
    yield* Scope.addFinalizer(p.scope, Effect.sync(updater.stop));
    return updater;
  });

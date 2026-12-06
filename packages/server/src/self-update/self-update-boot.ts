import { resolve } from "node:path";
import { type Context, Effect, Scope, Stream } from "effect";
import type { SqlClient } from "effect/sql";
import type { SelfUpdateLaunch } from "../config.js";
import * as Projects from "../db/projects.js";
import type { BoardServiceShape } from "../kanban/board-service.js";
import type { KanbanEngineShape } from "../kanban/engine.js";
import { childPath } from "../login-path.js";
import type { SettingsServiceShape } from "../settings/settings-service.js";
import { makeSelfUpdater, type SelfUpdater } from "./self-update.js";

/*
 * Self-update at server boot (packaged app only: the desktop hands over the launch facts). The
 * updater's deps from the board engine (live runs, the dispatcher hold), the merge queue (a merge
 * in flight), the settings (the repo path, the status line) and the board service (the build
 * failure card, in the project whose path is the repo).
 */

const log = (line: string) => console.error(`[server] ${line}`);

export const startSelfUpdate = (p: {
  readonly db: Context.Context<SqlClient.SqlClient>;
  readonly launch: SelfUpdateLaunch;
  readonly dataDir: string;
  readonly board: KanbanEngineShape;
  readonly boardService: BoardServiceShape;
  readonly settings: SettingsServiceShape;
  readonly mergeInFlight: () => boolean;
  /** Chat turns going now (any thread, card or not): a restart would cut them off. */
  readonly chatTurns: () => number;
  readonly scope: Scope.Scope;
}): Effect.Effect<SelfUpdater> =>
  Effect.gen(function* () {
    const runQuiet = (effect: Effect.Effect<unknown, unknown>, what: string) =>
      Effect.runPromise(
        effect.pipe(
          Effect.asVoid,
          Effect.catchCause(() => Effect.sync(() => log(`self-update: ${what} failed`))),
        ),
      );
    const updater = yield* Effect.sync(() =>
      makeSelfUpdater({
        launch: p.launch,
        dataDir: p.dataDir,
        repoPath: () => p.settings.get().selfUpdate.repoPath,
        liveRuns: () => p.board.liveRunCount() + p.chatTurns(),
        mergeInFlight: p.mergeInFlight,
        holdDispatch: (on) => runQuiet(p.board.setDispatchHold(on), "dispatcher hold"),
        status: (line) => runQuiet(p.settings.setSelfUpdateStatus(line), "status"),
        buildFailed: (repoPath, sha, tail) =>
          runQuiet(
            Effect.gen(function* () {
              const projects = yield* Projects.list().pipe(Effect.provideContext(p.db));
              const project = projects.find((x) => resolve(x.path) === resolve(repoPath));
              if (project === undefined) {
                log(`self-update: no project at ${repoPath} for the build failure card`);
                return;
              }
              yield* p.boardService.create({
                projectId: project.id,
                column: "todo",
                title: `Fix: self-update build failed at ${sha.slice(0, 7)}`,
                description: [
                  `The self-update build of ${sha} failed (it is not retried for this commit).`,
                  `Full log: ${p.dataDir}/self-update/build-${sha.slice(0, 7)}.log`,
                  "",
                  "```",
                  tail,
                  "```",
                ].join("\n"),
              });
            }),
            "build failure card",
          ),
        childPath,
        log,
      }),
    );
    yield* Scope.addFinalizer(p.scope, Effect.sync(updater.stop));
    // The owner set or changed the repo: a check now, so Settings shows where it stands.
    let lastRepo = p.settings.get().selfUpdate.repoPath;
    yield* p.settings.changes.pipe(
      Stream.runForEach((s) =>
        Effect.sync(() => {
          if (s.selfUpdate.repoPath === lastRepo) return;
          lastRepo = s.selfUpdate.repoPath;
          updater.kick();
        }),
      ),
      Effect.forkIn(p.scope),
    );
    return updater;
  });

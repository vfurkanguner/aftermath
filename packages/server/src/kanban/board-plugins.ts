import { homedir } from "node:os";
import { join } from "node:path";
import { BOARD_PLUGINS_KEY_PREFIX, boardPluginsValid, CardInvalid, parseBoardPlugins } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import * as Settings from "../db/settings.js";
import { boardRunUserSettings, installedPluginDirs } from "../skills/service.js";
import { projectKey } from "./e2e-config.js";

/*
 * AFT-612: the plugins a project's board runs load (`boardPlugins.<projectId>`, default none).
 * A board run loads the project's own settings, CLAUDE.md and skills plus these plugins, never
 * the rest of the owner's user config (its plugins, hooks, skills, CLAUDE.md). Owner chats keep
 * the full setup.
 */

export const boardPluginsKey = (projectId: string): string => projectKey(BOARD_PLUGINS_KEY_PREFIX, projectId);

/** The project's allowed plugin keys (none stored: none). Needs the SQL client. */
export const readBoardPlugins = (projectId: string) =>
  Effect.map(Settings.get(boardPluginsKey(projectId)), (stored) => parseBoardPlugins(Option.getOrUndefined(stored)));

/**
 * Replaces the list with `keys` (duplicates once); none deletes the row. A key that is not
 * `name@marketplace`, or too many, fails `CardInvalid("board-plugins")` before anything is written.
 */
export const writeBoardPlugins = (projectId: string, keys: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (!boardPluginsValid(keys)) return yield* Effect.fail(new CardInvalid({ reason: "board-plugins" }));
    const unique = [...new Set(keys)];
    yield* unique.length === 0
      ? Settings.remove(boardPluginsKey(projectId))
      : Settings.set(boardPluginsKey(projectId), unique.join(", "));
    return unique;
  });

/** The Claude config a turn on `configDir`'s account reads (`null`: the default account, `~/.claude`). */
export const claudeConfigDirOf = (configDir: string | null, home: string = homedir()): string =>
  configDir ?? join(home, ".claude");

/**
 * A board run's plugin folders: the project's allowed keys that are installed in the turn
 * account's config, as absolute install paths. An allowed key not installed there is skipped.
 */
export const boardRunPluginDirs = (projectId: string, configDir: string) =>
  Effect.flatMap(readBoardPlugins(projectId), (keys) => Effect.promise(() => installedPluginDirs(configDir, keys)));

/**
 * The part of a turn's context that makes it a board run: on a card's thread, the allowed plugin
 * folders and the kept user settings (`boardRunUserSettings`); on any other thread (an owner
 * chat, a scheduled chat), nothing, so it keeps the owner's full setup.
 */
export const boardRunTurnContext = (cardThread: boolean, projectId: string, configDir: string | null) =>
  cardThread
    ? Effect.gen(function* () {
        const dir = claudeConfigDirOf(configDir);
        const boardRunPlugins = yield* boardRunPluginDirs(projectId, dir);
        const boardRunSettings = yield* Effect.promise(() => boardRunUserSettings(dir));
        return { boardRunPlugins, boardRunSettings };
      })
    : Effect.succeed({});

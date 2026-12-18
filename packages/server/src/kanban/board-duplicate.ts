import {
  BOARD_DUPLICATE_KEY_PREFIXES,
  BOARD_PRESET_KEY_PREFIX,
  BOARD_PROJECT_SETTING_FIELDS,
  BOARD_PROJECT_SETTING_GLOBAL_KEYS,
  type Project,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";

/*
 * UI v3 P8a `DuplicateBoard`. A board is its project, and a project is one checkout (`projects.path`
 * is unique): the checkout's merge queue, its worktree folder and its project lock are all keyed by
 * it, so two boards on one checkout would merge into the same branch from two queues. A copy is
 * therefore a new project for another checkout of the repo (a second clone or a linked worktree),
 * with the source's board settings, its icon and a card key derived from the source's; no cards,
 * no chats, no sharing.
 */

/** Every per-board setting prefix a copy takes (`<prefix>.<projectId>`). */
export const duplicatePrefixes = (): ReadonlyArray<string> => [
  ...BOARD_DUPLICATE_KEY_PREFIXES,
  ...Object.values(BOARD_PRESET_KEY_PREFIX),
  ...BOARD_PROJECT_SETTING_FIELDS.map((f) => BOARD_PROJECT_SETTING_GLOBAL_KEYS[f]),
];

/**
 * The new board, in one transaction: the project row, then each stored setting of the source
 * copied under the new id. Null when a project already runs `path` (nothing written).
 */
export const duplicateBoard = (source: Project, target: { readonly path: string; readonly name: string }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (Option.isSome(yield* Projects.getByPath(target.path))) return null;
          const copy = yield* Projects.insertNew({
            name: target.name,
            path: target.path,
            cardKey: source.cardKey ?? null,
            icon: source.icon ?? null,
          });
          for (const prefix of new Set(duplicatePrefixes())) {
            const value = yield* Settings.get(`${prefix}.${source.id}`);
            if (Option.isSome(value)) yield* Settings.set(`${prefix}.${copy.id}`, value.value);
          }
          return copy;
        }),
      )
      .pipe(Effect.orDie);
  });

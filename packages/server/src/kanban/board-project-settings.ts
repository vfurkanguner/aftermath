import {
  AGENT_RUN_DEPTH_MAX,
  AGENT_RUN_DEPTH_MIN,
  AUTO_ROUNDS_MAX,
  AUTO_ROUNDS_MIN,
  BOARD_PROJECT_SETTING_FIELDS,
  BOARD_PROJECT_SETTING_GLOBAL_KEYS,
  type BoardProjectSettingField,
  boardProjectSettingKey,
  type WatchdogLimits,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import * as Settings from "../db/settings.js";
import { watchdogInvalid } from "./watchdog.js";

/*
 * P7a per-board settings. A board (project) may override the `BOARD_PROJECT_SETTING_FIELDS`;
 * each override is stored as `<global key>.<projectId>` and the board falls back to the global
 * value for every field it does not override. The engine keeps every override in memory (read at
 * boot, written through `writeProjectOverrides`), so each run reads its project's value at once.
 */

export interface ProjectBoardSettings {
  readonly agentsManageCards: boolean;
  readonly agentRunDepth: number;
  readonly autoPipeline: boolean;
  readonly updateFromMain: boolean;
  readonly autoRounds: number;
  readonly watchdog: WatchdogLimits;
}
export type ProjectBoardOverrides = Partial<ProjectBoardSettings>;

const intIn = (raw: string, min: number, max: number): number | undefined => {
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number.parseInt(raw, 10);
  return n >= min && n <= max ? n : undefined;
};
const flag = (raw: string): boolean | undefined => (raw === "true" ? true : raw === "false" ? false : undefined);
const limits = (raw: string): WatchdogLimits | undefined => {
  try {
    const o = JSON.parse(raw) as Record<string, unknown> | null;
    if (typeof o !== "object" || o === null) return undefined;
    const l = {
      idleMin: o.idleMin,
      implementMin: o.implementMin,
      reviewMin: o.reviewMin,
      testMin: o.testMin,
      suiteIdleMin: o.suiteIdleMin,
    } as WatchdogLimits;
    return watchdogInvalid(l) ? undefined : l;
  } catch {
    return undefined;
  }
};

/** A stored override, or undefined when it is unreadable (the board then follows the global value). */
export const parseOverride = <F extends BoardProjectSettingField>(field: F, raw: string): ProjectBoardSettings[F] | undefined => {
  switch (field) {
    case "agentsManageCards":
    case "autoPipeline":
    case "updateFromMain":
      return flag(raw) as ProjectBoardSettings[F] | undefined;
    case "agentRunDepth":
      return intIn(raw, AGENT_RUN_DEPTH_MIN, AGENT_RUN_DEPTH_MAX) as ProjectBoardSettings[F] | undefined;
    case "autoRounds":
      return intIn(raw, AUTO_ROUNDS_MIN, AUTO_ROUNDS_MAX) as ProjectBoardSettings[F] | undefined;
    case "watchdog":
      return limits(raw) as ProjectBoardSettings[F] | undefined;
  }
  return undefined;
};

const encode = (field: BoardProjectSettingField, value: ProjectBoardSettings[BoardProjectSettingField]): string =>
  field === "watchdog" ? JSON.stringify(value) : String(value);

/** The board's values: its overrides over the global ones. */
export const effectiveSettings = (global: ProjectBoardSettings, overrides: ProjectBoardOverrides | undefined): ProjectBoardSettings =>
  overrides === undefined ? global : { ...global, ...overrides };

/** The fields `overrides` sets, in `BOARD_PROJECT_SETTING_FIELDS` order. */
export const overriddenFields = (overrides: ProjectBoardOverrides | undefined): BoardProjectSettingField[] =>
  overrides === undefined ? [] : BOARD_PROJECT_SETTING_FIELDS.filter((f) => overrides[f] !== undefined);

/** Every board's stored overrides, by project id (unreadable values left out). Needs the SQL client. */
export const readAllOverrides = Effect.gen(function* () {
  const out = new Map<string, ProjectBoardOverrides>();
  for (const field of BOARD_PROJECT_SETTING_FIELDS) {
    const prefix = `${BOARD_PROJECT_SETTING_GLOBAL_KEYS[field]}.`;
    for (const [key, raw] of yield* Settings.listPrefix(prefix)) {
      const projectId = key.slice(prefix.length);
      if (projectId === "") continue;
      const value = parseOverride(field, raw);
      if (value === undefined) continue;
      out.set(projectId, { ...out.get(projectId), [field]: value });
    }
  }
  return out;
});

/**
 * Drops the `reset` overrides, then writes the `patch` fields as overrides, in one transaction
 * (the caller has checked every value). Returns the board's overrides now.
 */
export const writeProjectOverrides = (
  projectId: string,
  current: ProjectBoardOverrides | undefined,
  patch: ProjectBoardOverrides,
  reset: ReadonlyArray<BoardProjectSettingField>,
) =>
  Effect.gen(function* () {
    const next: Record<string, unknown> = { ...current };
    const sql = yield* SqlClient.SqlClient;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          for (const field of reset) {
            yield* Settings.remove(boardProjectSettingKey(field, projectId));
            delete next[field];
          }
          for (const field of BOARD_PROJECT_SETTING_FIELDS) {
            const value = patch[field];
            if (value === undefined) continue;
            yield* Settings.set(boardProjectSettingKey(field, projectId), encode(field, value));
            next[field] = value;
          }
        }),
      )
      .pipe(Effect.orDie);
    return next as ProjectBoardOverrides;
  });

import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/** How far back Skills counts a skill's uses. */
export const SKILL_USES_DAYS = 30;

/**
 * Skill name → how many times an agent loaded it since `sinceMs` (migration 0087's `skill_uses`,
 * one index range). Skills never loaded are absent.
 */
export const usesSince = (sinceMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ skill: string; n: number }>`
      SELECT skill, COUNT(*) AS n FROM skill_uses WHERE at_ms >= ${sinceMs} GROUP BY skill`;
    return new Map(rows.map((r) => [String(r.skill), Number(r.n)]));
  }).pipe(Effect.orDie);

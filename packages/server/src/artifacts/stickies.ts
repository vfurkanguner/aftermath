import { createHash } from "node:crypto";
import { ArtifactFailed, DESIGN_STICKIES_MAX, DESIGN_STICKY_COLORS, DESIGN_STICKY_INK, type DesignSticky } from "@aftermath/contracts";
import { Effect, PubSub, Stream } from "effect";
import { SqlClient } from "effect/sql";
import type { ArtifactsShape } from "./service.js";

/*
 * The owner's own notes on a design's canvas (migration 0108). Kept apart from the design's files,
 * which agents read: nothing here is given to an agent's tool.
 */

export interface DesignStickiesShape {
  readonly watch: (id: string) => Stream.Stream<ReadonlyArray<DesignSticky>, ArtifactFailed>;
  readonly list: (id: string) => Effect.Effect<ReadonlyArray<DesignSticky>, ArtifactFailed>;
  /** Adds a note, or puts it in the place of the one with its id. */
  readonly put: (id: string, sticky: DesignSticky) => Effect.Effect<void, ArtifactFailed>;
  readonly remove: (id: string, stickyId: string) => Effect.Effect<void, ArtifactFailed>;
}

const COLUMNS = "id, page, x, y, width, height, font, color, text";

export const makeDesignStickies = (opts: { readonly sql: SqlClient.SqlClient; readonly artifacts: Pick<ArtifactsShape, "get"> }): DesignStickiesShape => {
  const { sql, artifacts } = opts;
  const changes = Effect.runSync(PubSub.unbounded<string>());
  const db = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, ArtifactFailed> => effect.pipe(Effect.catchCause(() => Effect.fail(new ArtifactFailed({ reason: "db" }))));
  const designOf = (id: string) => artifacts.get(id).pipe(Effect.flatMap(({ artifact }) => (artifact.kind === "design" ? Effect.succeed(artifact) : Effect.fail(new ArtifactFailed({ reason: "not-found" })))));
  const read = (id: string) => db(sql.unsafe<DesignSticky>(`SELECT ${COLUMNS} FROM design_stickies WHERE artifact_id = ? ORDER BY rowid`, [id]));
  const list: DesignStickiesShape["list"] = (id) => designOf(id).pipe(Effect.andThen(read(id)));

  return {
    list,
    watch: (id) =>
      Stream.unwrap(
        // Subscribed before the first read, so no change falls between them.
        Effect.map(PubSub.subscribe(changes), (subscription) =>
          Stream.concat(Stream.succeed(id), Stream.fromSubscription(subscription).pipe(Stream.filter((about) => about === id))).pipe(Stream.mapEffect(() => list(id))),
        ),
      ),
    put: (id, s) =>
      Effect.gen(function* () {
        yield* designOf(id);
        const there = yield* read(id);
        if (there.length >= DESIGN_STICKIES_MAX && !there.some((one) => one.id === s.id)) return yield* Effect.fail(new ArtifactFailed({ reason: "refused" }));
        yield* db(
          sql`INSERT INTO design_stickies (artifact_id, id, page, x, y, width, height, font, color, text) VALUES (${id}, ${s.id}, ${s.page}, ${s.x}, ${s.y}, ${s.width}, ${s.height}, ${s.font}, ${s.color}, ${s.text})
            ON CONFLICT (artifact_id, id) DO UPDATE SET page = excluded.page, x = excluded.x, y = excluded.y, width = excluded.width, height = excluded.height, font = excluded.font, color = excluded.color, text = excluded.text`,
        );
        yield* PubSub.publish(changes, id);
      }),
    remove: (id, stickyId) =>
      Effect.gen(function* () {
        yield* designOf(id);
        yield* db(sql`DELETE FROM design_stickies WHERE artifact_id = ${id} AND id = ${stickyId}`);
        yield* PubSub.publish(changes, id);
      }),
  };
};

/** What tells one set of notes from another; null without any. */
export const stickiesHash = (all: ReadonlyArray<DesignSticky>): string | null => (all.length === 0 ? null : createHash("sha256").update(JSON.stringify([...all].sort((a, b) => (a.id < b.id ? -1 : 1)))).digest("hex"));

const escaped = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** A note as a page of its own, for a link: the share's page shows files. */
export const stickyPage = (s: DesignSticky): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Note</title><style>html,body{margin:0;min-height:100%;background:${DESIGN_STICKY_COLORS[s.color]}}body{box-sizing:border-box;padding:${s.font}px;color:${DESIGN_STICKY_INK};font:${s.font}px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif;white-space:pre-wrap;overflow-wrap:anywhere}</style></head><body>${escaped(s.text)}</body></html>`;

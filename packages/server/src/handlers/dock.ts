import {
  DockLayout,
  DockRpcs,
  LAYOUT_ID,
  LAYOUT_MAX_BYTES,
  LAYOUT_VERSION,
  LayoutTooLarge,
  LayoutVersionUnsupported,
  NotFound,
  type SaveLayoutEnvelope,
} from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { projectHead } from "../chat/git.js";
import { getLayout, putLayout } from "../db/layouts.js";
import * as Projects from "../db/projects.js";
import { dbBoundary } from "./chat.js";

const decodeLayout = Schema.decodeUnknownOption(DockLayout);

/** A stored row that no longer parses or decodes is treated as absent; its body is never logged. */
const readLayout = Effect.gen(function* () {
  const row = yield* getLayout(LAYOUT_ID);
  // The version check is the DockLayout schema literal: another version decodes to None.
  if (Option.isNone(row)) return null;
  const decoded = Option.flatMap(
    Option.liftThrowable((body: string): unknown => JSON.parse(body))(row.value.body),
    decodeLayout,
  );
  if (Option.isNone(decoded)) {
    yield* Effect.sync(() => console.error("[server] stored layout unreadable"));
    return null;
  }
  return decoded.value;
});

export const dockHandlersLayer = DockRpcs.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const withSql = Effect.provideService(SqlClient.SqlClient, sql);
    return {
      GetLayout: () => readLayout.pipe(withSql, dbBoundary("GetLayout")),
      SaveLayout: ({ layout }: { layout: SaveLayoutEnvelope }) =>
        Effect.gen(function* () {
          if (layout.version !== LAYOUT_VERSION) {
            return yield* Effect.fail(
              new LayoutVersionUnsupported({ version: layout.version, supported: LAYOUT_VERSION }),
            );
          }
          const body = JSON.stringify(layout);
          const bytes = Buffer.byteLength(body);
          if (bytes > LAYOUT_MAX_BYTES) {
            return yield* Effect.fail(new LayoutTooLarge({ bytes, max: LAYOUT_MAX_BYTES }));
          }
          yield* putLayout(LAYOUT_ID, LAYOUT_VERSION, body);
        }).pipe(withSql, dbBoundary("SaveLayout")),
      GetProjectHead: ({ projectId }: { projectId: string }) =>
        Effect.gen(function* () {
          const project = yield* Projects.get(projectId);
          if (Option.isNone(project)) {
            return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
          }
          return yield* projectHead(project.value.path);
        }).pipe(withSql, dbBoundary("GetProjectHead")),
    };
  }),
);

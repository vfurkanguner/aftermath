import {
  DockLayout,
  DockRpcs,
  LAYOUT_ID,
  LAYOUT_MAX_BYTES,
  LAYOUT_VERSION,
  REMOTE_HOST_ID_PATTERN,
  REMOTE_LAYOUT_PREFIX,
  LayoutTooLarge,
  LayoutVersionUnsupported,
  type SaveLayoutEnvelope,
} from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { projectHead } from "../chat/git.js";
import { getLayout, putLayout } from "../db/layouts.js";
import { workdirFor } from "../workdir.js";
import { dbBoundary } from "./chat.js";

const decodeLayout = Schema.decodeUnknownOption(DockLayout);

/** A stored row that no longer parses or decodes is treated as absent; its body is never logged. */
/** This Mac's own window, or a paired host's window (`hostId`): its layout lives here, on the client. */
const layoutIdOf = (hostId: string | undefined): string | undefined =>
  hostId === undefined ? LAYOUT_ID : REMOTE_HOST_ID_PATTERN.test(hostId) ? `${REMOTE_LAYOUT_PREFIX}${hostId}` : undefined;

const readLayout = (id: string) => Effect.gen(function* () {
  const row = yield* getLayout(id);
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
      GetLayout: ({ hostId }: { hostId?: string }) => {
        const id = layoutIdOf(hostId);
        return id === undefined ? Effect.succeed(null) : readLayout(id).pipe(withSql, dbBoundary("GetLayout"));
      },
      SaveLayout: ({ layout, hostId }: { layout: SaveLayoutEnvelope; hostId?: string }) =>
        Effect.gen(function* () {
          const id = layoutIdOf(hostId);
          if (id === undefined) return;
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
          yield* putLayout(id, LAYOUT_VERSION, body);
        }).pipe(withSql, dbBoundary("SaveLayout")),
      // With a thread: that thread's workdir (a card's worktree), else the project root.
      GetProjectHead: ({ projectId, threadId }: { projectId: string; threadId?: string }) =>
        workdirFor(projectId, threadId).pipe(
          Effect.flatMap((workdir) => projectHead(workdir.path)),
          withSql,
          dbBoundary("GetProjectHead"),
        ),
    };
  }),
);

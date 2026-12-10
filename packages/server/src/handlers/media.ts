import { execFile } from "node:child_process";
import { MediaRpcs, MediaUnavailable, NotFound } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { AttachmentStore } from "../media/attachment-store.js";
import { MediaGrants } from "../media/grants.js";
import { currentRemote } from "../remote/caller.js";
import { dbBoundary } from "./chat.js";

/** macOS's own opener: `open <path>` in the default app, `open -R <path>` in Finder. */
const OPEN_BIN = "/usr/bin/open";

/**
 * Hands the file to `open`, detached. A hidden e2e run never reaches the screen: the call is only
 * logged (the same rule as the desktop's own e2e guards).
 */
const openOnHost = (path: string, reveal: boolean) =>
  Effect.sync(() => {
    if (process.env.AFTERMATH_E2E_HIDDEN === "1") {
      console.error(`[server] attachment ${reveal ? "reveal" : "open"} suppressed (e2e)`);
      return;
    }
    execFile(OPEN_BIN, reveal ? ["-R", path] : [path], () => undefined).unref();
  });

/** Uploads and grants. Payloads, names and bytes are never logged here. */
export const mediaHandlersLayer = MediaRpcs.toLayer(
  Effect.gen(function* () {
    const store = yield* AttachmentStore;
    const grants = yield* MediaGrants;
    return {
      // Remote access: the row records the uploader's account (null for this Mac's own window).
      BeginAttachment: (payload, { client }) =>
        currentRemote.pipe(
          Effect.flatMap((remote) => store.begin({ ...payload, clientId: client.id, accountId: remote?.accountId ?? null })),
          dbBoundary("BeginAttachment"),
        ),
      // No database work: a defect here stays a defect (the RPC has no DbError).
      AppendAttachmentChunk: (payload) => store.append(payload),
      CommitAttachment: ({ attachmentId }) =>
        store.commit(attachmentId).pipe(dbBoundary("CommitAttachment")),
      DiscardAttachment: ({ attachmentId }) =>
        store.discard(attachmentId).pipe(dbBoundary("DiscardAttachment")),
      GrantMedia: ({ source }) => grants.grant(source).pipe(dbBoundary("GrantMedia")),
      PreviewAttachment: ({ attachmentId }) =>
        store.preview(attachmentId).pipe(
          Effect.flatMap(
            (result): Effect.Effect<{ readonly text: string; readonly truncated: boolean }, NotFound | MediaUnavailable> => {
              if (result === "unknown") return Effect.fail(new NotFound({ what: "attachment", id: attachmentId }));
              if (result === "not-text") return Effect.fail(new MediaUnavailable({ reason: "not-media" }));
              if (result === "missing") return Effect.fail(new MediaUnavailable({ reason: "not-found" }));
              return Effect.succeed(result);
            },
          ),
          dbBoundary("PreviewAttachment"),
        ),
      OpenAttachment: ({ attachmentId, reveal }) =>
        store.pathOf(attachmentId).pipe(
          Effect.flatMap((path) =>
            Option.isNone(path)
              ? Effect.fail(new NotFound({ what: "attachment", id: attachmentId }))
              : openOnHost(path.value, reveal),
          ),
          dbBoundary("OpenAttachment"),
        ),
    };
  }),
);

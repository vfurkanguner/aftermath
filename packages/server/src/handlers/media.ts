import { MediaRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { AttachmentStore } from "../media/attachment-store.js";
import { MediaGrants } from "../media/grants.js";
import { dbBoundary } from "./chat.js";

/** Uploads and grants. Payloads, names and bytes are never logged here. */
export const mediaHandlersLayer = MediaRpcs.toLayer(
  Effect.gen(function* () {
    const store = yield* AttachmentStore;
    const grants = yield* MediaGrants;
    return {
      BeginAttachment: (payload, { client }) =>
        store.begin({ ...payload, clientId: client.id }).pipe(dbBoundary("BeginAttachment")),
      // No database work: a defect here stays a defect (the RPC has no DbError).
      AppendAttachmentChunk: (payload) => store.append(payload),
      CommitAttachment: ({ attachmentId }) =>
        store.commit(attachmentId).pipe(dbBoundary("CommitAttachment")),
      DiscardAttachment: ({ attachmentId }) =>
        store.discard(attachmentId).pipe(dbBoundary("DiscardAttachment")),
      GrantMedia: ({ source }) => grants.grant(source).pipe(dbBoundary("GrantMedia")),
    };
  }),
);

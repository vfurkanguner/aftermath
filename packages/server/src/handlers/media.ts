import { MediaRpcs } from "@aftermath/contracts";
import { Effect } from "effect";

/** Placeholder so the server serves the full `AftermathRpcs` group; Task 5 replaces it. */
const NOT_WIRED = "media RPCs are wired in Task 5";

export const mediaHandlersLayer = MediaRpcs.toLayer({
  BeginAttachment: () => Effect.die(NOT_WIRED),
  AppendAttachmentChunk: () => Effect.die(NOT_WIRED),
  CommitAttachment: () => Effect.die(NOT_WIRED),
  DiscardAttachment: () => Effect.die(NOT_WIRED),
  GrantMedia: () => Effect.die(NOT_WIRED),
});

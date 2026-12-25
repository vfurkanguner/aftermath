import { ArtifactRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import type { DesignCommentsShape } from "./comments.js";
import type { ArtifactsShape } from "./service.js";
import type { ArtifactSharesShape } from "./shares.js";

/** Artifact RPCs (the side panel's Artifacts tab, the chat's artifact card). */
export const artifactHandlersLayer = (artifacts: ArtifactsShape, comments: DesignCommentsShape, shares: ArtifactSharesShape) =>
  ArtifactRpcs.toLayer({
    ListArtifacts: ({ projectId }) => artifacts.list(projectId),
    GetArtifact: ({ id }) =>
      Effect.gen(function* () {
        const detail = yield* artifacts.get(id);
        const share = yield* shares.get(id);
        return share === null ? detail : { ...detail, share };
      }),
    ShareArtifact: ({ id }) => shares.share(id),
    UnshareArtifact: ({ id }) => shares.unshare(id).pipe(Effect.asVoid),
    GetDesign: ({ id, version }) => artifacts.canvas(id, version),
    EditDesign: ({ id, edits }) => artifacts.editDesign(id, edits),
    RestoreArtifact: ({ id, version }) => artifacts.restore(id, version),
    WatchDesignComments: ({ id }) => comments.watch(id),
    SetDesignFollower: ({ id, follower }) => comments.setFollower(id, follower),
    AddDesignComment: (input) => comments.add(input),
    ReplyDesignComment: ({ commentId, text }) => comments.reply(commentId, null, text),
    ResolveDesignComment: ({ commentId, resolved }) => comments.resolve(commentId, resolved),
    SendDesignComment: ({ commentId }) => comments.send(commentId),
    SendDesignRequest: (input) => comments.request(input),
    GrantArtifact: ({ id, version }) => artifacts.grant(id, version),
  });

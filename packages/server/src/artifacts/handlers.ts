import { ArtifactRpcs } from "@aftermath/contracts";
import type { DesignCommentsShape } from "./comments.js";
import type { ArtifactsShape } from "./service.js";

/** Artifact RPCs (the side panel's Artifacts tab, the chat's artifact card). */
export const artifactHandlersLayer = (artifacts: ArtifactsShape, comments: DesignCommentsShape) =>
  ArtifactRpcs.toLayer({
    ListArtifacts: ({ projectId }) => artifacts.list(projectId),
    GetArtifact: ({ id }) => artifacts.get(id),
    GetDesign: ({ id, version }) => artifacts.screens(id, version),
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

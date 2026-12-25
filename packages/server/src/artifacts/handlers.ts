import { ArtifactRpcs } from "@aftermath/contracts";
import type { ArtifactsShape } from "./service.js";

/** Artifact RPCs (the side panel's Artifacts tab, the chat's artifact card). */
export const artifactHandlersLayer = (artifacts: ArtifactsShape) =>
  ArtifactRpcs.toLayer({
    ListArtifacts: ({ projectId }) => artifacts.list(projectId),
    GetArtifact: ({ id }) => artifacts.get(id),
    GetDesign: ({ id, version }) => artifacts.screens(id, version),
    GrantArtifact: ({ id, version }) => artifacts.grant(id, version),
  });

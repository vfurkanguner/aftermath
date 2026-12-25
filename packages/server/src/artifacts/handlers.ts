import { ArtifactFailed, ArtifactRpcs, PRINT_A4, parseWhiteboard, parseWorkbook } from "@aftermath/contracts";
import { Effect } from "effect";
import { pdfWork } from "../pdf/pdf.js";
import { ARTIFACT_COPY } from "./service.js";
import { sheetChange } from "./sheet-tools.js";
import { whiteboardChange } from "./whiteboard-tools.js";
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
    GetWhiteboard: ({ id, version }) =>
      artifacts.docText(id, "whiteboard", version).pipe(Effect.flatMap((d) => Effect.try({ try: () => parseWhiteboard(d.text), catch: () => new ArtifactFailed({ reason: "storage" }) }))),
    GetSheet: ({ id, version }) =>
      artifacts.docText(id, "sheet", version).pipe(Effect.flatMap((d) => Effect.try({ try: () => parseWorkbook(d.text), catch: () => new ArtifactFailed({ reason: "storage" }) }))),
    EditSheet: ({ id, edits }) => artifacts.editDoc(id, "sheet", sheetChange(() => edits)),
    GetPdf: ({ id, version }) => artifacts.pdfFile(id, version).pipe(Effect.map(({ bytes }) => ({ bytes }))),
    EditPdf: ({ id, edits }) => artifacts.editPdf(id, async (file) => (await pdfWork("edit", file ?? new Uint8Array(), { edits })).file),
    PrintArtifact: ({ id, version }) =>
      artifacts.print(null, { artifactId: id, version }, PRINT_A4).pipe(
        Effect.map((bytes) => ({ bytes })),
        Effect.mapError((e) => new ArtifactFailed({ reason: e.message === ARTIFACT_COPY.noPrinter ? "no-printer" : e.message === ARTIFACT_COPY.notFound ? "not-found" : "refused" })),
      ),
    EditWhiteboard: ({ id, edits }) => artifacts.editDoc(id, "whiteboard", whiteboardChange(() => edits)),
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

import { type Artifact, ArtifactFailed, ArtifactRpcs, PRINT_A4, parseSystem, parseWhiteboard, parseWorkbook } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { hiddenFrom } from "../db/remote-grants.js";
import { currentViewer } from "../notify/handlers.js";
import { pdfWork } from "../pdf/pdf.js";
import { currentRemote } from "../remote/caller.js";
import { screenFile } from "./design.js";
import { ARTIFACT_COPY } from "./service.js";
import { sheetChange } from "./sheet-tools.js";
import { whiteboardChange } from "./whiteboard-tools.js";
import type { DesignCommentsShape } from "./comments.js";
import type { DesignLiveShape } from "./live.js";
import type { ArtifactsShape, PublishRefused } from "./service.js";
import { systemChange } from "./system-tools.js";
import type { ArtifactSharesShape } from "./shares.js";
import type { DesignStickiesShape } from "./stickies.js";

const NO_APP: ReadonlySet<string> = new Set([ARTIFACT_COPY.noPrinter, ARTIFACT_COPY.noPictures]);
/** Why it was refused, for the owner's window: the words are the agents'. */
const refusal = (e: PublishRefused): ArtifactFailed => new ArtifactFailed({ reason: NO_APP.has(e.message) ? "no-printer" : e.message === ARTIFACT_COPY.notFound ? "not-found" : "refused" });

/** Who asks, when it is another person than the owner. */
const person = Effect.map(currentRemote, (remote) => (remote === undefined || remote.isOwner ? undefined : remote.accountId));

/**
 * Artifact RPCs (the side panel's Artifacts tab, the chat's artifact card). Another person's calls
 * passed the access guard's `design` resolver; what they list is narrowed here.
 */
export const artifactHandlersLayer = (artifacts: ArtifactsShape, comments: DesignCommentsShape, shares: ArtifactSharesShape, live: DesignLiveShape, stickies: DesignStickiesShape, sql: SqlClient.SqlClient) =>
  ArtifactRpcs.toLayer({
    ListArtifacts: ({ projectId }) =>
      Effect.gen(function* () {
        const all = yield* artifacts.list(projectId);
        const account = yield* person;
        if (account === undefined) return all;
        // Only the designs of the chats shared with them: the ones they may open.
        const designs = all.filter((a: Artifact) => a.kind === "design" && a.threadId !== null);
        const hidden = yield* hiddenFrom(account, designs.map((a) => a.threadId!)).pipe(Effect.provideService(SqlClient.SqlClient, sql));
        return designs.filter((a) => !hidden.has(a.threadId!));
      }),
    GetArtifact: ({ id }) =>
      Effect.gen(function* () {
        const detail = yield* artifacts.get(id);
        if ((yield* person) !== undefined) return detail;
        const share = yield* shares.get(id);
        return share === null ? detail : { ...detail, share };
      }),
    ShareArtifact: ({ id }) => shares.share(id),
    UnshareArtifact: ({ id }) => shares.unshare(id).pipe(Effect.asVoid),
    GetArtifactSharing: ({ id }) => shares.sharing(id),
    SetArtifactSharing: ({ id, change }) => shares.sharing(id, change),
    GetDesign: ({ id, version }) =>
      Effect.gen(function* () {
        const design = yield* artifacts.canvas(id, version);
        // A frame's URL works on this Mac only; another reads the page and shows it itself.
        return (yield* currentRemote) === undefined ? design : { ...design, screens: design.screens.map((s) => ({ ...s, url: null })) };
      }),
    ReadDesignScreen: ({ id, version, screen }) =>
      Effect.gen(function* () {
        const { artifact } = yield* artifacts.get(id);
        const { bytes } = yield* artifacts.read(artifact.projectId, id, version, screenFile(screen));
        if (artifact.kind !== "design" || bytes === null) return yield* Effect.fail(new ArtifactFailed({ reason: "not-found" }));
        return { html: Buffer.from(bytes).toString("utf8") };
      }),
    WatchDesign: ({ id }, { client }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* artifacts.get(id);
          return live.watch(id, client.id, yield* currentViewer);
        }),
      ),
    PointInDesign: ({ id, at, screens }, { client }) => live.point(id, client.id, at, screens),
    EditDesign: ({ id, edits }, { client }) => (edits.length === 0 ? artifacts.editDesign(id, edits) : live.own(id, client.id, artifacts.editDesign(id, edits))),
    GetWhiteboard: ({ id, version }) =>
      artifacts.docText(id, "whiteboard", version).pipe(Effect.flatMap((d) => Effect.try({ try: () => parseWhiteboard(d.text), catch: () => new ArtifactFailed({ reason: "storage" }) }))),
    GetSheet: ({ id, version }) =>
      artifacts.docText(id, "sheet", version).pipe(Effect.flatMap((d) => Effect.try({ try: () => parseWorkbook(d.text), catch: () => new ArtifactFailed({ reason: "storage" }) }))),
    EditSheet: ({ id, edits }) => artifacts.editDoc(id, "sheet", sheetChange(() => edits)),
    GetPdf: ({ id, version }) => artifacts.pdfFile(id, version).pipe(Effect.map(({ bytes }) => ({ bytes }))),
    EditPdf: ({ id, edits }) => artifacts.editPdf(id, async (file) => (await pdfWork("edit", file ?? new Uint8Array(), { edits })).file),
    PrintArtifact: ({ id, ...source }) =>
      artifacts.print(null, { artifactId: id, ...source }, PRINT_A4).pipe(
        Effect.map((bytes) => ({ bytes })),
        Effect.mapError(refusal),
      ),
    ExportArtifact: ({ id, ...input }) => artifacts.exportAs(null, { artifactId: id, ...input }).pipe(Effect.mapError(refusal)),
    FindInDesign: ({ id, version, text, matchCase }) => artifacts.find(null, id, text, matchCase, version).pipe(Effect.mapError(refusal)),
    GetDesignSystem: ({ id, version }) =>
      artifacts.docText(id, "system", version).pipe(Effect.flatMap((d) => Effect.try({ try: () => parseSystem(d.text), catch: () => new ArtifactFailed({ reason: "storage" }) }))),
    EditDesignSystem: ({ id, edits }) => artifacts.editDoc(id, "system", systemChange(() => edits)),
    EditWhiteboard: ({ id, edits }) => artifacts.editDoc(id, "whiteboard", whiteboardChange(() => edits)),
    RestoreArtifact: ({ id, version }, { client }) => live.own(id, client.id, artifacts.restore(id, version)),
    WatchDesignStickies: ({ id }) => stickies.watch(id),
    PutDesignSticky: ({ id, sticky }) => stickies.put(id, sticky),
    RemoveDesignSticky: ({ id, stickyId }) => stickies.remove(id, stickyId),
    WatchDesignComments: ({ id }) => comments.watch(id),
    SetDesignFollower: ({ id, follower }) => comments.setFollower(id, follower),
    AddDesignComment: (input) => comments.add(input),
    ReplyDesignComment: ({ commentId, text }) => comments.reply(commentId, null, text),
    ResolveDesignComment: ({ commentId, resolved }) => comments.resolve(commentId, resolved),
    SendDesignComment: ({ commentId }) => comments.send(commentId),
    SendDesignRequest: (input) => comments.request(input),
    GrantArtifact: ({ id, version }) => artifacts.grant(id, version),
  });

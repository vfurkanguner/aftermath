import { DesignLiveState, DesignPoint, LIVE_SCREENS_MAX } from "./design-live.js";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { AgentId } from "./domain.js";
import { HtmlRenderGrant } from "./browser.js";
import { DESIGN_EDITS_MAX, DesignEdit, DesignFound, DesignGrid, DesignGuide, DesignPage, DesignScreen, DesignSystemUse, DesignTweak } from "./design-model.js";
import { DesignSystem, SYSTEM_EDITS_MAX, SystemEdit } from "./design-system.js";
import { PDF_EDITS_MAX, PdfEdit } from "./pdf.js";
import { SHEET_EDITS_MAX, SheetEdit, Workbook } from "./sheet-model.js";
import { Whiteboard, WHITEBOARD_EDITS_MAX, WhiteboardEdit } from "./whiteboard.js";
import { DesignSticky } from "./design-stickies.js";
import { DesignComments, DesignFollower } from "./design-notes.js";
import { DesignTarget } from "./design-target.js";

/*
 * Artifacts: what an agent makes for the owner to look at, kept in Aftermath's data folder (never in
 * the repo), one numbered version per publish. A `page` is one HTML page with its own files; a
 * `design` is a canvas of screens, one HTML file each; a `whiteboard` is notes, shapes and lines; a `sheet` is a spreadsheet; a `pdf` is that; a `system` is a design system. Any
 * agent makes them, through the in-process tool server `aftermath-artifacts`. They are shown in the
 * side panel; what is a page of its own, in a frame that reaches no network. Browser-safe: Schema and RPC definitions only.
 */

export const ARTIFACT_KINDS = ["page", "design", "whiteboard", "sheet", "pdf", "system"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/** Longest title and version note, in characters (the server trims and cuts a longer one). */
export const ARTIFACT_TITLE_MAX = 120;
export const ARTIFACT_NOTE_MAX = 200;
/** The most one version holds: its files, and their bytes in all. */
export const ARTIFACT_MAX_FILES = 200;
export const ARTIFACT_MAX_BYTES = 32 * 1024 * 1024;
/** The page a version opens on. */
export const ARTIFACT_ENTRY = "index.html";

/** A screen and its page's URL, for a sandboxed frame that reaches no network; null until it is drawn. */
export const GrantedScreen = Schema.Struct({ ...DesignScreen.fields, url: Schema.NullOr(Schema.String) });
export type GrantedScreen = typeof GrantedScreen.Type;
/** One version of a design. Without pages of its own, every screen is on one. */
export const GrantedDesign = Schema.Struct({ pages: Schema.Array(DesignPage), tweaks: Schema.Array(DesignTweak), guides: Schema.Array(DesignGuide), grid: Schema.optionalKey(DesignGrid), system: Schema.optionalKey(DesignSystemUse), screens: Schema.Array(GrantedScreen) });
export type GrantedDesign = typeof GrantedDesign.Type;

export const Artifact = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  /** The chat that made it; `null` once that chat is deleted. */
  threadId: Schema.NullOr(Schema.String),
  kind: Schema.Literals(ARTIFACT_KINDS),
  title: Schema.String,
  /** The agent that published the newest version. */
  agent: AgentId,
  /** The newest version's number (the first is 1). */
  version: Schema.Number,
  createdMs: Schema.Number,
  updatedMs: Schema.Number,
});
export type Artifact = typeof Artifact.Type;

export const ArtifactVersion = Schema.Struct({
  version: Schema.Number,
  /** What changed, in the agent's words; empty when it gave none. */
  note: Schema.String,
  agent: AgentId,
  createdMs: Schema.Number,
});
export type ArtifactVersion = typeof ArtifactVersion.Type;

/** An artifact's link, and what it shows. */
export const ArtifactShare = Schema.Struct({
  url: Schema.String,
  version: Schema.Number,
  /** The artifact's `updatedMs` when it was copied: another one now, and the link shows an older state. */
  updatedMs: Schema.Number,
  /** The owner's notes on the canvas are others now than on the link. */
  notesChanged: Schema.optionalKey(Schema.Boolean),
});
export type ArtifactShare = typeof ArtifactShare.Type;

/**
 * Who a link opens for, besides its owner and the people invited: nobody (`invited`), an
 * organization's members (`team`), anyone signed in (`account`: links from before there was a
 * choice), anyone (`anyone`, no sign-in).
 */
export const ShareAccess = Schema.Literals(["invited", "team", "account", "anyone"]);
export type ShareAccess = typeof ShareAccess.Type;
export const ArtifactSharing = Schema.Struct({
  access: ShareAccess,
  teamId: Schema.NullOr(Schema.String),
  /** The email addresses invited, oldest first. */
  people: Schema.Array(Schema.String),
  /** The owner's organizations. */
  teams: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  /** People just added whom no email went to: the owner sends them the link. */
  unsent: Schema.Array(Schema.String),
});
export type ArtifactSharing = typeof ArtifactSharing.Type;
export const SharingChange = Schema.Struct({
  access: Schema.optionalKey(ShareAccess),
  /** With `access: "team"`. */
  teamId: Schema.optionalKey(Schema.String),
  add: Schema.optionalKey(Schema.Array(Schema.String)),
  remove: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type SharingChange = typeof SharingChange.Type;

export const ArtifactDetail = Schema.Struct({
  artifact: Artifact,
  /** Newest first. */
  versions: Schema.Array(ArtifactVersion),
  /** A design's newest version: how many screens it has, and how many are drawn. */
  screens: Schema.optionalKey(Schema.Struct({ total: Schema.Number, drawn: Schema.Number })),
  /** Present while it is shared by link. */
  share: Schema.optionalKey(ArtifactShare),
});
export type ArtifactDetail = typeof ArtifactDetail.Type;

export const ARTIFACT_FAILURE_REASONS = [
  "db",
  "not-found",
  "storage",
  "not-sent",
  /** The owner's change does not fit what is there now (an agent changed it meanwhile). */
  "refused",
  // Sharing by link.
  "signed-out",
  "offline",
  "other-account",
  "too-large",
  "share-full",
  "people-full",
  "sharing-off",
  "nothing-drawn",
  "not-shareable",
  /** Only the Mac app makes a PDF of a page. */
  "no-printer",
] as const;
export type ArtifactFailureReason = (typeof ARTIFACT_FAILURE_REASONS)[number];

/** Why sharing, or ending a share, did not go through; the owner and the agents read the same words. */
export const SHARE_FAILURE_COPY: Partial<Record<ArtifactFailureReason, string>> = {
  "signed-out": "Sharing needs an Aftermath account. Sign in in Settings › Accounts.",
  offline: "Aftermath's server did not answer. Try again in a moment.",
  "other-account": "Another account made this link. Sign in to that one to change it or end it.",
  "too-large": "This artifact is too large to share.",
  "share-full": "This account shares as much as it may. Stop sharing something first.",
  "people-full": "A link is for 100 people at most. Remove someone first.",
  "sharing-off": "Sharing is not available on this server yet.",
  "nothing-drawn": "Nothing is drawn yet, so there is nothing to share.",
  "not-shareable": "A PDF can't be shared by link yet. The owner can download it from the side panel.",
};

/** What an artifact is taken out as. */
export const EXPORT_KINDS = ["png", "svg", "html", "zip"] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];
/** A PNG's pixels to a CSS pixel. */
export const EXPORT_SCALES = [1, 2, 3] as const;
export type ExportScale = (typeof EXPORT_SCALES)[number];
export const ExportedFile = Schema.Struct({ name: Schema.String, type: Schema.String, bytes: Schema.Uint8ArrayFromBase64 });
export type ExportedFile = typeof ExportedFile.Type;

export class ArtifactFailed extends Schema.TaggedError<ArtifactFailed>()("ArtifactFailed", {
  reason: Schema.Literals(ARTIFACT_FAILURE_REASONS),
}) {}

export const ArtifactRpcs = RpcGroup.make(
  /** A project's artifacts, or every project's, the most recently published first. */
  Rpc.make("ListArtifacts", {
    payload: { projectId: Schema.optionalKey(Schema.String) },
    success: Schema.Array(Artifact),
    error: ArtifactFailed,
  }),
  /** One artifact and its versions. */
  Rpc.make("GetArtifact", {
    payload: { id: Schema.String },
    success: ArtifactDetail,
    error: ArtifactFailed,
  }),
  /** A capability for one version's files, for a sandboxed frame that reaches no network. */
  Rpc.make("GrantArtifact", {
    payload: { id: Schema.String, version: Schema.Number },
    success: HtmlRenderGrant,
    error: ArtifactFailed,
  }),
  /** One version of a design: its screens, each with a capability for its page. */
  Rpc.make("GetDesign", {
    payload: { id: Schema.String, version: Schema.Number },
    success: GrantedDesign,
    error: ArtifactFailed,
  }),
  /** The owner's own changes on the canvas, all or none: the first after an agent's makes a version, the next go into it. */
  Rpc.make("EditDesign", {
    payload: { id: Schema.String, edits: Schema.Array(DesignEdit).check(Schema.isMaxLength(DESIGN_EDITS_MAX)) },
    success: Artifact,
    error: ArtifactFailed,
  }),
  /** One drawn screen's page, for a window whose own Mac shows it (`GrantDesignScreen`). */
  Rpc.make("ReadDesignScreen", { payload: { id: Schema.String, version: Schema.Number, screen: Schema.String }, success: Schema.Struct({ html: Schema.String }), error: ArtifactFailed }),
  /** Who else has the design open, now and as it changes; being on it is what tells them of this window. */
  Rpc.make("WatchDesign", { payload: { id: Schema.String }, success: DesignLiveState, error: ArtifactFailed, stream: true }),
  /** Where this window's pointer is on the design, and the screens taken in it, for the others. */
  Rpc.make("PointInDesign", { payload: { id: Schema.String, at: Schema.NullOr(DesignPoint), screens: Schema.Array(Schema.String).check(Schema.isMaxLength(LIVE_SCREENS_MAX)) }, success: Schema.Void, error: ArtifactFailed }),
  /** One version of a spreadsheet. */
  Rpc.make("GetSheet", { payload: { id: Schema.String, version: Schema.Number }, success: Workbook, error: ArtifactFailed }),
  /** The owner's own changes, as `EditDesign`'s. */
  Rpc.make("EditSheet", {
    payload: { id: Schema.String, edits: Schema.Array(SheetEdit).check(Schema.isMaxLength(SHEET_EDITS_MAX)) },
    success: Artifact,
    error: ArtifactFailed,
  }),
  /** One version of a PDF: the file. */
  Rpc.make("GetPdf", { payload: { id: Schema.String, version: Schema.Number }, success: Schema.Struct({ bytes: Schema.Uint8ArrayFromBase64 }), error: ArtifactFailed }),
  /** The owner's own highlights and form entries, as `EditDesign`'s. */
  Rpc.make("EditPdf", {
    payload: { id: Schema.String, edits: Schema.Array(PdfEdit).check(Schema.isMaxLength(PDF_EDITS_MAX)) },
    success: Artifact,
    error: ArtifactFailed,
  }),
  /** One version of any other artifact as a PDF, to download: a design's screens (every one that shows without `screens`) a page each. */
  Rpc.make("PrintArtifact", { payload: { id: Schema.String, version: Schema.Number, screens: Schema.optionalKey(Schema.Array(Schema.String)) }, success: Schema.Struct({ bytes: Schema.Uint8ArrayFromBase64 }), error: ArtifactFailed }),
  /**
   * One version as files to keep. A design: these screens (every one that shows without any), one
   * file, or a zip of several; with `selector`, one element of one screen. `zip`: pages that work by themselves.
   * `scale`: a PNG's (default 2). `clear`: a design's pictures without the page's own background.
   */
  Rpc.make("ExportArtifact", {
    payload: { id: Schema.String, version: Schema.Number, as: Schema.Literals(EXPORT_KINDS), screens: Schema.optionalKey(Schema.Array(Schema.String)), selector: Schema.optionalKey(Schema.String), scale: Schema.optionalKey(Schema.Literals(EXPORT_SCALES)), clear: Schema.optionalKey(Schema.Boolean) },
    success: ExportedFile,
    error: ArtifactFailed,
  }),
  /** The words in a design's drawn screens, by screen. */
  Rpc.make("FindInDesign", { payload: { id: Schema.String, version: Schema.Number, text: Schema.String, matchCase: Schema.Boolean }, success: Schema.Array(DesignFound), error: ArtifactFailed }),
  /** One version of a design system. */
  Rpc.make("GetDesignSystem", { payload: { id: Schema.String, version: Schema.Number }, success: DesignSystem, error: ArtifactFailed }),
  /** The owner's own changes, as `EditDesign`'s. */
  Rpc.make("EditDesignSystem", {
    payload: { id: Schema.String, edits: Schema.Array(SystemEdit).check(Schema.isMaxLength(SYSTEM_EDITS_MAX)) },
    success: Artifact,
    error: ArtifactFailed,
  }),
  /** One version of a whiteboard. */
  Rpc.make("GetWhiteboard", { payload: { id: Schema.String, version: Schema.Number }, success: Whiteboard, error: ArtifactFailed }),
  /** The owner's own changes, as `EditDesign`'s. */
  Rpc.make("EditWhiteboard", {
    payload: { id: Schema.String, edits: Schema.Array(WhiteboardEdit).check(Schema.isMaxLength(WHITEBOARD_EDITS_MAX)) },
    success: Artifact,
    error: ArtifactFailed,
  }),
  /** Publishes an earlier version again, as the newest. */
  Rpc.make("RestoreArtifact", { payload: { id: Schema.String, version: Schema.Number }, success: Artifact, error: ArtifactFailed }),
  /** Shares the newest version by link, or puts it behind the link there is. */
  Rpc.make("ShareArtifact", { payload: { id: Schema.String }, success: ArtifactShare, error: ArtifactFailed }),
  /** Ends the link and deletes the online copy. */
  Rpc.make("UnshareArtifact", { payload: { id: Schema.String }, success: Schema.Void, error: ArtifactFailed }),
  /** Who the artifact's link opens for. */
  Rpc.make("GetArtifactSharing", { payload: { id: Schema.String }, success: ArtifactSharing, error: ArtifactFailed }),
  /** Changes it; people added get an email. */
  Rpc.make("SetArtifactSharing", { payload: { id: Schema.String, change: SharingChange }, success: ArtifactSharing, error: ArtifactFailed }),
  /** The owner's own notes on a design's canvas, now and as they change. */
  Rpc.make("WatchDesignStickies", { payload: { id: Schema.String }, success: Schema.Array(DesignSticky), error: ArtifactFailed, stream: true }),
  /** Adds one, or puts it in the place of the one with its id. */
  Rpc.make("PutDesignSticky", { payload: { id: Schema.String, sticky: DesignSticky }, success: Schema.Void, error: ArtifactFailed }),
  Rpc.make("RemoveDesignSticky", { payload: { id: Schema.String, stickyId: Schema.String }, success: Schema.Void, error: ArtifactFailed }),
  /** A design's comments and who follows them, now and as they change. */
  Rpc.make("WatchDesignComments", { payload: { id: Schema.String }, success: DesignComments, error: ArtifactFailed, stream: true }),
  Rpc.make("SetDesignFollower", { payload: { id: Schema.String, follower: DesignFollower }, success: Schema.Void, error: ArtifactFailed }),
  /** Stored, then sent to the follower in the design's chat; its id. */
  Rpc.make("AddDesignComment", {
    payload: { id: Schema.String, screenId: Schema.String, x: Schema.Number, y: Schema.Number, target: Schema.NullOr(DesignTarget), text: Schema.String },
    success: Schema.String,
    error: ArtifactFailed,
  }),
  Rpc.make("ReplyDesignComment", { payload: { commentId: Schema.String, text: Schema.String }, success: Schema.Void, error: ArtifactFailed }),
  Rpc.make("ResolveDesignComment", { payload: { commentId: Schema.String, resolved: Schema.Boolean }, success: Schema.Void, error: ArtifactFailed }),
  /** Sends a comment that no agent answered to the follower (again): `not-sent` when that failed. */
  Rpc.make("SendDesignComment", { payload: { commentId: Schema.String }, success: Schema.Void, error: ArtifactFailed }),
  /** A request about a picked element, to the design's chat. */
  Rpc.make("SendDesignRequest", {
    payload: { id: Schema.String, screenId: Schema.String, target: Schema.NullOr(DesignTarget), /** Taken with it. */ more: Schema.optionalKey(Schema.Array(Schema.Struct({ screenId: Schema.String, target: DesignTarget })).check(Schema.isMaxLength(60))), text: Schema.String },
    success: Schema.Void,
    error: ArtifactFailed,
  }),
);

// ------------------------------------------------------------ the agents' tools

export const ARTIFACTS_SERVER_NAME = "aftermath-artifacts";
export const ARTIFACT_TOOL_NAMES = ["artifact_publish", "artifact_list", "artifact_read", "artifact_rename", "artifact_restore", "artifact_delete", "artifact_share", "artifact_unshare", "design_create", "design_screen", "design_edit", "design_remove_screen", "design_page", "design_tweak", "design_style", "design_arrange", "design_find", "design_guides", "design_use_system", "design_look", "design_export", "design_people", "design_comments", "design_comment_update", "system_create", "system_read", "system_set", "system_remove", "whiteboard_create", "whiteboard_read", "whiteboard_put", "whiteboard_diagram", "whiteboard_remove", "whiteboard_order", "sheet_create", "sheet_read", "sheet_write", "sheet_format", "sheet_rows", "sheet_sort", "sheet_fill", "sheet_tabs", "pdf_open", "pdf_create", "pdf_read", "pdf_search", "pdf_highlight", "pdf_fill", "pdf_pages", "pdf_show"] as const;
export const ARTIFACT_PUBLISH_TOOL = `mcp__${ARTIFACTS_SERVER_NAME}__artifact_publish`;
/** Publishes an old version again, as the newest. */
export const ARTIFACT_RESTORE_TOOL = `mcp__${ARTIFACTS_SERVER_NAME}__artifact_restore`;

/** The tools whose result may name a version they made (a design's: the first of a turn's changes to it). */
export const ARTIFACT_MAKING_TOOLS: ReadonlyArray<string> = [
  ARTIFACT_PUBLISH_TOOL,
  ARTIFACT_RESTORE_TOOL,
  ...["design_create", "design_screen", "design_edit", "design_remove_screen", "design_page", "design_tweak", "design_style", "design_arrange", "design_find", "design_guides", "design_use_system", "system_create", "system_set", "system_remove", "whiteboard_create", "whiteboard_put", "whiteboard_diagram", "whiteboard_remove", "whiteboard_order", "sheet_create", "sheet_write", "sheet_format", "sheet_rows", "sheet_sort", "sheet_fill", "sheet_tabs", "pdf_open", "pdf_create", "pdf_highlight", "pdf_fill", "pdf_pages"].map((tool) => `mcp__${ARTIFACTS_SERVER_NAME}__${tool}`),
];

export interface ArtifactRef {
  readonly id: string;
  readonly version: number;
}

/** How an `artifact_publish` result names what it made, for the chat and the side panel: `[artifact:<id>@<version>]`. */
export const artifactMarker = (ref: ArtifactRef): string => `[artifact:${ref.id}@${ref.version}]`;
/** The artifact and version an `artifact_publish` result names (it starts with the marker), or null. */
export const artifactOfToolResult = (text: string): ArtifactRef | null => {
  const m = /^\s*\[artifact:([A-Za-z0-9-]{1,64})@(\d{1,6})\]/.exec(text);
  return m === null ? null : { id: m[1]!, version: Number(m[2]) };
};

/**
 * The artifact a finished tool call published, or null. An ACP agent (Muse) does not say which tool
 * it called (its call shows as `Tool`), so a call with no `mcp__` name is known by its result; one
 * that names another tool never counts, whatever its text says.
 */
export const artifactOfToolCall = (name: string, output: string | null, isError: boolean): ArtifactRef | null =>
  output === null || isError || (!ARTIFACT_MAKING_TOOLS.includes(name) && name.startsWith("mcp__")) ? null : artifactOfToolResult(unwrapped(output));

/** A result an agent passes on as its MCP JSON (`{"content":[{"type":"text","text":…}]}`), as its text. */
const unwrapped = (output: string): string => {
  if (!/^\s*[[{]"/.test(output)) return output;
  const at = output.indexOf('"[artifact:');
  return at < 0 || at > 200 ? output : output.slice(at + 1);
};

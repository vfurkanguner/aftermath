import { Schema } from "effect";
import { type DesignTweak, tweakCss } from "./design-model.js";
import { AgentId } from "./domain.js";
import { commentsWord, lineCommentsOf } from "./line-comments.js";

/*
 * What the owner says about a design from its canvas: a comment pinned to a screen, or a request
 * about a picked element. Either goes to the design's chat as an owner message whose first line is
 * a marker and a label (`[design-comment:…] Comment 2 on Payment`): the chat draws the label, the
 * agent gets `designNotePrompt` in its place. Browser-safe.
 */

export const DESIGN_NOTE_MAX = 10_000;
/** A target's words are cut here. */
export const DESIGN_LABEL_MAX = 60;

/** What was under the pointer, as the screen's own page told it: text to point with, nothing more. */
export const DESIGN_TARGET_KINDS = ["button", "link", "field", "heading", "image", "text", "area"] as const;
export const DesignTarget = Schema.Struct({
  /** Its words; empty when it has none. */
  label: Schema.String,
  kind: Schema.Literals(DESIGN_TARGET_KINDS),
  /** Its CSS path in the screen's page. */
  selector: Schema.String,
});
export type DesignTarget = typeof DesignTarget.Type;

export const DESIGN_NOBODY = "nobody";
export const DesignFollower = Schema.Union([AgentId, Schema.Literal(DESIGN_NOBODY)]);
export type DesignFollower = typeof DesignFollower.Type;

export const DesignCommentMessage = Schema.Struct({
  id: Schema.String,
  /** The agent that wrote it; null: the owner. */
  agent: Schema.NullOr(AgentId),
  text: Schema.String,
  /** The version an agent's reply made; null when it changed nothing. */
  version: Schema.NullOr(Schema.Number),
  createdMs: Schema.Number,
});
export type DesignCommentMessage = typeof DesignCommentMessage.Type;

export const DesignComment = Schema.Struct({
  id: Schema.String,
  /** 1, 2, 3… within the design. */
  number: Schema.Number,
  /** What it is pinned to: a screen, or a page's empty canvas (`placeOnPage`). */
  screenId: Schema.String,
  screenName: Schema.String,
  /** Its place in the screen, in the screen's CSS pixels; on a page, in the canvas's. */
  x: Schema.Number,
  y: Schema.Number,
  target: Schema.NullOr(DesignTarget),
  /** Its last message went to an agent. */
  sent: Schema.Boolean,
  resolved: Schema.Boolean,
  /** Oldest first; the first is the comment. */
  messages: Schema.Array(DesignCommentMessage),
});
export type DesignComment = typeof DesignComment.Type;

export const DesignComments = Schema.Struct({
  /** Who edits what is commented; `nobody` when the design's chat was deleted. */
  follower: DesignFollower,
  /** Oldest first. */
  comments: Schema.Array(DesignComment),
});
export type DesignComments = typeof DesignComments.Type;

const PAGE = "page:";
/** An empty place on a page, where a screen's id is asked for. */
export const placeOnPage = (page: string): string => `${PAGE}${page}`;
/** The page such a place is on; null: it is a screen. */
export const pageOfPlace = (screenId: string): string | null => (screenId.startsWith(PAGE) ? screenId.slice(PAGE.length) : null);

/** An agent's answer is still to come. */
export const awaitsReply = (c: DesignComment): boolean => !c.resolved && c.messages.at(-1)?.agent === null;

const SELECTOR = /^[a-zA-Z0-9 >:()_#-]{0,400}$/;
/** A picked element's path, or empty when it is not one. */
export const cleanSelector = (selector: string): string => (SELECTOR.test(selector) ? selector : "");
/** A target as told by a page (untrusted): cut and checked. */
export const cleanTarget = (t: DesignTarget): DesignTarget => ({
  label: Array.from(t.label.replace(/\s+/g, " ").trim()).slice(0, DESIGN_LABEL_MAX).join(""),
  kind: t.kind,
  selector: cleanSelector(t.selector),
});

/** `“Pay $84” button`, or `area` when it has no words. */
export const targetText = (t: DesignTarget): string => (t.label === "" ? t.kind : `“${t.label}” ${t.kind}`);

/** An element of a screen. */
export interface DesignPlace {
  readonly screenId: string;
  readonly selector: string;
}

export interface DesignNote {
  readonly artifactId: string;
  /** Or an empty place on a page (`placeOnPage`): then `selector` is where, as `x y`. */
  readonly screenId: string;
  readonly selector: string;
  /** What else the owner took with it. */
  readonly more?: readonly DesignPlace[];
  /** The comment it is; absent: a request about a picked element. */
  readonly commentId?: string;
  readonly label: string;
  readonly text: string;
}

export const designNoteText = (n: DesignNote): string =>
  `[design-${n.commentId === undefined ? "select" : "comment"}:${[n.artifactId, n.screenId, ...(n.commentId === undefined ? [] : [n.commentId])].join("/")}#${n.selector}${(n.more ?? []).map((m) => `|${m.screenId}#${m.selector}`).join("")}] ${n.label.replace(/\s+/g, " ").trim()}\n\n${n.text}`;

const NOTE = /^\[design-(select|comment):([A-Za-z0-9-]{1,64})\/((?:page:)?[a-z0-9-]{1,64})(?:\/([A-Za-z0-9-]{1,64}))?#([a-zA-Z0-9 >:()_#-]{0,400})((?:\|[a-z0-9-]{1,64}#[a-zA-Z0-9 >:()_#-]{0,400}){0,60})\] ([^\n]*)\n\n/;
/** The note a message is, or null. */
export const designNoteOf = (message: string): DesignNote | null => {
  const m = NOTE.exec(message);
  if (m === null || (m[1] === "comment") !== (m[4] !== undefined)) return null;
  return {
    artifactId: m[2]!,
    screenId: m[3]!,
    selector: m[5]!,
    ...(m[4] === undefined ? {} : { commentId: m[4] }),
    ...(m[6] === "" ? {} : { more: m[6]!.slice(1).split("|").map((one) => ({ screenId: one.slice(0, one.indexOf("#")), selector: one.slice(one.indexOf("#") + 1) })) }),
    label: m[7]!,
    text: message.slice(m[0].length),
  };
};

/** A message as one reads it in a list: a note without its marker, comments on changed lines by their count. */
export const withoutNoteMarker = (message: string): string => {
  const read = lineCommentsOf(message);
  if (read !== null) return read.text === "" ? commentsWord(read.comments.length) : `${commentsWord(read.comments.length)}: ${read.text}`;
  const note = designNoteOf(message);
  return note === null ? message : `${note.label}: ${note.text}`;
};

const REPLY = "Your last message of this turn is shown as your reply under the comment: say in a line or two what changed, or ask there if you need a decision. design_comments shows what was said under it before.";
/** What the agent gets for a note. */
export const designNotePrompt = (n: DesignNote): string => {
  const page = pageOfPlace(n.screenId);
  return page === null ? screenNotePrompt(n) : pageNotePrompt(n, page);
};
const pageNotePrompt = (n: DesignNote, page: string): string => {
  const [x = "0", y = "0"] = n.selector.split(" ");
  return [
    `The owner commented on an empty place of the canvas of the design you draw: ${n.label}. The place: page ${page}, x ${x}, y ${y}, as design_screen takes them.`,
    n.text,
    `Do it in the design, with the design_ tools (aftermath-artifacts). If they ask for a screen, put it at that place; if they mean the screens beside it, read those first (artifact_read, file <screen>.html). Change only what was asked, not the project's files.\n${REPLY}`,
    `The design's id: ${n.artifactId}`,
  ].join("\n\n");
};
const screenNotePrompt = (n: DesignNote): string =>
  [
    `${n.commentId === undefined ? "The owner picked something on" : "The owner commented on"} the design you draw on the canvas, screen ${n.screenId}: ${n.label}.${n.selector === "" ? "" : ` Its CSS path in the screen: ${n.selector}`}`,
    ...(n.more === undefined ? [] : [`They took these with it, and mean them all:\n${n.more.map((m) => `- screen ${m.screenId}, ${m.selector === "" ? "the whole of it" : m.selector}`).join("\n")}`]),
    n.text,
    [
      `Do it in the design, with the design_ tools (aftermath-artifacts): read the screen first (artifact_read, file ${n.screenId}.html), then design_edit, or design_screen for a larger change. Change only what was asked, not the project's files.`,
      n.commentId === undefined
        ? "End with one line on what changed."
        : REPLY,
    ].join("\n"),
    `The design's id: ${n.artifactId}`,
  ].join("\n\n");

const BUILD_HOW =
  "They show how the result looks and reads. Build it with the project's own components, styles and data, not by pasting their HTML: match the layout, the copy and the states, and connect what the screens imply. Check the result against each screen before you finish, and say what you left out.";
const BUILD_NOTE = "\n\nThe owner adds:\n";
const tweaksLine = (tweaks: ReadonlyArray<DesignTweak> | undefined): readonly string[] =>
  tweaks === undefined || tweaks.length === 0
    ? []
    : [`Their CSS reads these values; the owner has set them, so use these and not the fallbacks: ${tweaks.map((t) => `--${t.id} ${tweakCss(t)}`).join(", ")}. Links between them (data-go, href="<screen>.html") show where each control leads.`];
const noteText = (note: string | undefined): string => (note === undefined || note.trim() === "" ? "" : `${BUILD_NOTE}${note.trim()}`);

interface DesignBuildInput {
  readonly id: string;
  readonly title: string;
  readonly version: number;
  readonly screens: ReadonlyArray<DesignScreenRef>;
  readonly tweaks?: ReadonlyArray<DesignTweak>;
  /** The owner's own words to the agent. */
  readonly note?: string;
}
/** What the building agent is told: which screens, at which version, and that they are a picture, not code. */
export const designBuildPrompt = (d: DesignBuildInput): string =>
  [
    `Build the design “${d.title}” in this project.`,
    `Its screens, each a page to read with artifact_read (aftermath-artifacts; artifact ${d.id}, version ${d.version}):\n${d.screens.map((s) => `- ${s.name}, ${s.width} × ${s.height}: ${s.id}.html`).join("\n")}`,
    ...tweaksLine(d.tweaks),
    BUILD_HOW,
  ].join("\n\n") + noteText(d.note);

/** The same for an agent outside Aftermath, which has no artifact_read: the screens' own HTML comes with it. */
export const designCopyPrompt = (d: Omit<DesignBuildInput, "id" | "version" | "screens"> & { readonly screens: ReadonlyArray<DesignScreenRef & { readonly html: string }> }): string =>
  [
    `Build the design “${d.title}” in this project. Its screens, each an HTML page:`,
    ...d.screens.map((s) => {
      // Longer than any run of backticks in the page.
      const fence = "`".repeat(Math.max(3, ...(s.html.match(/`+/g) ?? []).map((run) => run.length + 1)));
      return `${s.name}, ${s.width} × ${s.height} (${s.id}.html)\n${fence}html\n${s.html.trim()}\n${fence}`;
    }),
    ...tweaksLine(d.tweaks),
    BUILD_HOW,
  ].join("\n\n") + noteText(d.note);

/** A design handed to an agent, as the message that did it says. */
export interface DesignBuild {
  readonly artifactId: string;
  readonly title: string;
  readonly version: number;
  readonly screenIds: readonly string[];
  readonly note: string;
}
const BUILD = /^Build the design “([^\n]*)” in this project\.\n\nIts screens, each a page to read with artifact_read \(aftermath-artifacts; artifact ([A-Za-z0-9-]{1,64}), version (\d{1,9})\):\n((?:- [^\n]*, \d+ × \d+: [a-z0-9-]{1,64}\.html\n)+)\n/;
/** The hand-off a message is (`designBuildPrompt`, unchanged), or null. */
export const designBuildOf = (message: string): DesignBuild | null => {
  const m = BUILD.exec(message);
  if (m === null) return null;
  const at = message.indexOf(BUILD_HOW, m[0].length);
  if (at === -1) return null;
  const rest = message.slice(at + BUILD_HOW.length);
  if (rest !== "" && !rest.startsWith(BUILD_NOTE)) return null;
  return {
    title: m[1]!,
    artifactId: m[2]!,
    version: Number(m[3]),
    screenIds: m[4]!.trimEnd().split("\n").map((line) => line.slice(line.lastIndexOf(": ") + 2, -".html".length)),
    note: rest.slice(BUILD_NOTE.length),
  };
};

interface DesignScreenRef {
  readonly id: string;
  readonly name: string;
  readonly width: number;
  readonly height: number;
}

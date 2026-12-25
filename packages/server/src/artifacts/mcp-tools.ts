import {
  type Artifact,
  ARTIFACT_ENTRY,
  DESIGN_CANVAS_FILE,
  DESIGN_SIZE,
  ARTIFACT_NOTE_MAX,
  ARTIFACT_TITLE_MAX,
  artifactChangedMarker,
  ArtifactFailed,
  artifactMarker,
  ARTIFACTS_SERVER_NAME,
  targetText,
  SHARE_FAILURE_COPY,
  type TurnToolResult,
  type TurnToolServer,
  withSideRevealParam,
} from "@aftermath/contracts";
import { Effect } from "effect";
import type { TurnCaller } from "../chat/chat-service.js";
import type { DesignCommentsShape } from "./comments.js";
import type { DesignChange } from "./design.js";
import type { ArtifactsShape, DesignChanged } from "./service.js";
import type { ArtifactSharesShape } from "./shares.js";

/*
 * The agents' artifact tools (`aftermath-artifacts`), the same for every agent: each adapter already
 * gives its agent the turn's in-process servers. On an owner's chat, scheduled ones included (they
 * only write to Aftermath's own data folder). A card's turn, whose work is judged by its diff, only
 * reads them (the design it builds); a remote non-owner's gets none. An artifact opens in the side
 * panel as it is published.
 */

export interface ArtifactToolsTurn {
  readonly threadId: string;
  readonly turnId: string;
  readonly projectId: string;
  readonly caller: TurnCaller;
  readonly cardTurn: boolean;
}

export const artifactToolsAllowedFor = (turn: ArtifactToolsTurn): boolean => turn.caller !== "remote-non-owner";
/** What a card's turn gets. */
const CARD_TOOLS: ReadonlyArray<string> = ["artifact_read"];

/** The most text one `artifact_read` returns; `offset` reads on. */
export const READ_MAX_CHARS = 100_000;
const TEXT_FILE = /\.(html?|css|m?js|json|svg|txt|md|csv|xml|map)$/i;

const ok = (text: string): TurnToolResult => ({ text, isError: false });
const refused = (text: string): TurnToolResult => ({ text, isError: true });

export const ARTIFACT_TOOL_COPY = {
  published: (a: Artifact) =>
    `${artifactMarker({ id: a.id, version: a.version })} Published "${a.title}", version ${a.version}. The owner sees it in the side panel. For a change, publish again with artifact "${a.id}".`,
  /** The version's marker once per turn (it opens the panel and draws the card); after it, only that the design changed. */
  drawn: ({ artifact: a, opened, screens, broken }: DesignChanged, done: string) => {
    const left = screens.filter((s) => !s.drawn).map((s) => s.name);
    return `${opened ? artifactMarker({ id: a.id, version: a.version }) : artifactChangedMarker(a.id)} ${done} Design "${a.title}" (id ${a.id}), version ${a.version}, ${screens.length} screens.${left.length === 0 ? "" : ` Not drawn yet: ${left.join(", ")}.`}${broken.length === 0 || left.length > 0 ? "" : ` Links that lead to no screen: ${broken.join(", ")}.`}`;
  },
  renamed: (a: Artifact) => `${artifactChangedMarker(a.id)} Renamed to "${a.title}".`,
  deleted: (a: Artifact) => `${artifactChangedMarker(a.id)} Deleted "${a.title}" and all its versions.`,
  shared: (id: string, url: string, version: number) => `${artifactChangedMarker(id)} Shared version ${version}: ${url}\nAnyone who has the link and signs in to an Aftermath account sees it. It stays at this version until you share it again.`,
  unshared: (a: Artifact) => `${artifactChangedMarker(a.id)} "${a.title}" is no longer shared; its link stopped working.`,
  none: "This project has no artifacts yet.",
  notFound: "There is no such artifact or version in this project. artifact_list lists them.",
  failed: "Aftermath could not reach its artifacts; try again.",
  noFile: (file: string, files: ReadonlyArray<string>) => `No file ${file} in this version. Its files: ${files.join(", ")}`,
  noComments: "This design has no comments.",
  noComment: "There is no comment with that number on this design. design_comments lists them.",
  commented: (id: string, n: number) => `${artifactChangedMarker(id)} Updated comment ${n}.`,
  notText: (file: string) => `${file} is not a text file.`,
} as const;

/** A string argument that says something; blank is as absent. */
const textOf = (input: Readonly<Record<string, unknown>>, key: string): string | undefined => {
  const v = input[key];
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
};
/** A whole number of at least `min`, given as a number or its text. */
const wholeOf = (input: Readonly<Record<string, unknown>>, key: string, min: number): number | undefined => {
  const v = input[key];
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
  return Number.isInteger(n) && n >= min ? n : undefined;
};

/** A text argument exactly as given (its spaces count). */
const rawOf = (input: Readonly<Record<string, unknown>>, key: string): string => {
  const v = input[key];
  return typeof v === "string" ? v : "";
};
/** Names given one per line, or as a list (some agents send one, or its JSON). */
const namesOf = (v: unknown): string[] => {
  const strings = (list: ReadonlyArray<unknown>): string[] => list.filter((n) => typeof n === "string");
  if (Array.isArray(v)) return strings(v);
  if (typeof v !== "string") return [];
  if (v.trim().startsWith("[")) {
    try {
      const list: unknown = JSON.parse(v);
      if (Array.isArray(list)) return strings(list);
    } catch {
      // Not JSON: names, as they stand.
    }
  }
  return v.split("\n");
};
/** A yes or no, as a boolean or its text; undefined when it is neither. */
const flagOf = (input: Readonly<Record<string, unknown>>, key: string): boolean | undefined => {
  const v = input[key];
  return v === true || v === "true" ? true : v === false || v === "false" ? false : undefined;
};
/** The text arguments given, by name. */
const textsOf = <K extends string>(input: Readonly<Record<string, unknown>>, keys: ReadonlyArray<K>): Partial<Record<K, string>> => {
  const out: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const v = input[key];
    const text = typeof v === "number" || typeof v === "boolean" ? String(v) : textOf(input, key);
    if (text !== undefined) out[key] = text;
  }
  return out;
};
/** Decimal numbers given; one that is not a number is passed on as NaN. */
const decimalsOf = <K extends string>(input: Readonly<Record<string, unknown>>, keys: ReadonlyArray<K>): Partial<Record<K, number>> => {
  const out: Partial<Record<K, number>> = {};
  for (const key of keys) {
    const v = input[key];
    if (v !== undefined && v !== null && v !== "") out[key] = Number(v);
  }
  return out;
};
/** The number arguments given; one that is not a whole number is passed on as NaN, which a size refuses. */
const numbersOf = <K extends string>(input: Readonly<Record<string, unknown>>, keys: ReadonlyArray<K>): Partial<Record<K, number>> => {
  const out: Partial<Record<K, number>> = {};
  for (const key of keys) {
    const v = input[key];
    if (v === undefined || v === null || v === "") continue;
    out[key] = wholeOf(input, key, -100_000) ?? Number.NaN;
  }
  return out;
};
const NOTE_PARAM = { name: "note", description: `What this turn changes, in a few words (at most ${ARTIFACT_NOTE_MAX} characters). The first change of a turn names the version.`, required: false } as const;

const failure = (e: ArtifactFailed) => Effect.succeed(refused(e.reason === "not-found" ? ARTIFACT_TOOL_COPY.notFound : (SHARE_FAILURE_COPY[e.reason] ?? ARTIFACT_TOOL_COPY.failed)));

export const artifactToolServer = (artifacts: Pick<ArtifactsShape, "publish" | "design" | "list" | "read" | "rename">, comments: Pick<DesignCommentsShape, "list" | "reply" | "resolve" | "agentOf">, shares: Pick<ArtifactSharesShape, "share" | "unshare" | "remove">, turn: ArtifactToolsTurn): TurnToolServer => {
  /** One change to a design (`id` undefined: the one it starts). */
  const draw = (id: string | undefined, input: Readonly<Record<string, unknown>>, change: DesignChange, done: string) => {
    const title = textOf(input, "title");
    const note = textOf(input, "note");
    if (id === undefined && change.do !== "plan") return Effect.succeed(refused(ARTIFACT_TOOL_COPY.notFound));
    return artifacts
      .design({
        threadId: turn.threadId,
        turnId: turn.turnId,
        projectId: turn.projectId,
        ...(id === undefined ? {} : { artifactId: id.trim() }),
        ...(title === undefined ? {} : { title }),
        ...(note === undefined ? {} : { note }),
        change,
      })
      .pipe(
        Effect.map((r) => ok(ARTIFACT_TOOL_COPY.drawn(r, done))),
        Effect.catch((e) => Effect.succeed(refused(e.message))),
      );
  };
  /** The comments of one of this project's designs. */
  const commentsOf = (input: Readonly<Record<string, unknown>>) =>
    Effect.gen(function* () {
      const id = textOf(input, "design")?.trim() ?? "";
      if (!(yield* artifacts.list(turn.projectId)).some((a) => a.id === id && a.kind === "design")) return yield* Effect.fail(new ArtifactFailed({ reason: "not-found" }));
      return { id, comments: (yield* comments.list(id)).comments };
    });
  return {
    name: ARTIFACTS_SERVER_NAME,
    tools: withSideRevealParam(ARTIFACTS_SERVER_NAME, [
    {
      name: "artifact_publish",
      description:
        "Publish an HTML page as an artifact the owner sees in Aftermath's side panel: a report, a chart, a comparison, a prototype, anything clearer looked at than read in the chat. Aftermath keeps its own copy of every version, outside the repo. Pass the page as html, or as path when it has files of its own. The page must be self-contained: it has no network, so inline its CSS and scripts or ship them in its folder, and use no CDN, web font or remote image. To change an artifact, publish again with its id: that adds a version.",
      params: [
        { name: "title", description: `The artifact's name, at most ${ARTIFACT_TITLE_MAX} characters. Required for a new one; omit it to keep the name.`, required: false },
        { name: "html", description: "The whole page, as one HTML document. Leaves no file in the project.", required: false },
        {
          name: "path",
          description: `In place of html: an .html file in this chat's folder, or a folder holding ${ARTIFACT_ENTRY} and the files it loads.`,
          required: false,
        },
        { name: "artifact", description: "The id of the artifact this is a new version of. Omit it for a new artifact.", required: false },
        { name: "note", description: `What changed in this version, in a few words (at most ${ARTIFACT_NOTE_MAX} characters).`, required: false },
      ],
      call: (input) => {
        const path = textOf(input, "path");
        const html = textOf(input, "html");
        const title = textOf(input, "title");
        const note = textOf(input, "note");
        const artifactId = textOf(input, "artifact")?.trim();
        return artifacts
          .publish({
            threadId: turn.threadId,
            projectId: turn.projectId,
            ...(path === undefined ? {} : { path }),
            ...(html === undefined ? {} : { html }),
            ...(title === undefined ? {} : { title }),
            ...(note === undefined ? {} : { note }),
            ...(artifactId === undefined ? {} : { artifactId }),
          })
          .pipe(
            Effect.map((a) => ok(ARTIFACT_TOOL_COPY.published(a))),
            Effect.catch((e) => Effect.succeed(refused(e.message))),
          );
      },
    },
    {
      name: "artifact_list",
      description: "List this project's artifacts, the newest first: id, title and version.",
      params: [],
      call: () =>
        artifacts.list(turn.projectId).pipe(
          Effect.map((all) => ok(all.length === 0 ? ARTIFACT_TOOL_COPY.none : all.map((a) => `${a.id}  "${a.title}"  ${a.kind}, version ${a.version}`).join("\n"))),
          Effect.orElseSucceed(() => refused(ARTIFACT_TOOL_COPY.failed)),
        ),
    },
    {
      name: "artifact_read",
      description: "Read a text file of an artifact, whichever agent made it. Read it before you change it: publishing replaces every file of the last version.",
      params: [
        { name: "artifact", description: "The artifact's id.", required: true },
        { name: "file", description: `The file to read (default ${ARTIFACT_ENTRY}; for a design ${DESIGN_CANVAS_FILE}, which lists its screens: each is in <screen id>.html).`, required: false },
        { name: "version", description: "The version to read (default the newest).", required: false },
        { name: "offset", description: "The character to start from, to read on in a long file (default 0).", required: false },
      ],
      call: (input) => {
        const asked = textOf(input, "file")?.trim();
        const offset = wholeOf(input, "offset", 0) ?? 0;
        const given = input["version"];
        const version = wholeOf(input, "version", 1);
        if (version === undefined && given !== undefined && given !== "") return Effect.succeed(refused(ARTIFACT_TOOL_COPY.notFound));
        return artifacts.read(turn.projectId, textOf(input, "artifact")?.trim() ?? "", version, asked).pipe(
          Effect.map((r) => {
            const file = r.file;
            if (r.bytes === null) return refused(ARTIFACT_TOOL_COPY.noFile(file, r.files));
            if (!TEXT_FILE.test(file)) return refused(ARTIFACT_TOOL_COPY.notText(file));
            const text = Buffer.from(r.bytes).toString("utf8");
            const end = Math.min(text.length, offset + READ_MAX_CHARS);
            const more = end < text.length ? ` Read on with offset ${end} (of ${text.length}).` : "";
            return ok(`"${r.artifact.title}", version ${r.version}. Files: ${r.files.join(", ")}.${more}\n\n${text.slice(offset, end)}`);
          }),
          Effect.catch(failure),
        );
      },
    },
    {
      name: "artifact_rename",
      description: "Give an artifact another title. Its page and versions stay as they are.",
      params: [
        { name: "artifact", description: "The artifact's id.", required: true },
        { name: "title", description: `The new title, at most ${ARTIFACT_TITLE_MAX} characters.`, required: true },
      ],
      call: (input) => {
        const title = textOf(input, "title");
        if (title === undefined) return Effect.succeed(refused("title is required."));
        return artifacts.rename(turn.projectId, textOf(input, "artifact")?.trim() ?? "", title).pipe(
          Effect.map((a) => ok(ARTIFACT_TOOL_COPY.renamed(a))),
          Effect.catch(failure),
        );
      },
    },
    {
      name: "artifact_restore",
      description: "Bring back an earlier version of an artifact: its files are published again as the newest version. Nothing is lost.",
      params: [
        { name: "artifact", description: "The artifact's id.", required: true },
        { name: "version", description: "The version to bring back.", required: true },
      ],
      call: (input) => {
        const version = wholeOf(input, "version", 1);
        const artifactId = textOf(input, "artifact")?.trim();
        if (version === undefined || artifactId === undefined) return Effect.succeed(refused(ARTIFACT_TOOL_COPY.notFound));
        return artifacts
          .publish({ threadId: turn.threadId, projectId: turn.projectId, artifactId, fromVersion: version, note: `Restored version ${version}` })
          .pipe(
            Effect.map((a) => ok(ARTIFACT_TOOL_COPY.published(a))),
            Effect.catch((e) => Effect.succeed(refused(e.message))),
          );
      },
    },
    {
      name: "artifact_delete",
      description: "Delete an artifact with every version of it. This cannot be undone: only when the owner asked for it, or for one you published by mistake in this chat.",
      params: [{ name: "artifact", description: "The artifact's id.", required: true }],
      call: (input) =>
        shares.remove(turn.projectId, textOf(input, "artifact")?.trim() ?? "").pipe(
          Effect.map((a) => ok(ARTIFACT_TOOL_COPY.deleted(a))),
          Effect.catch(failure),
        ),
    },
    {
      name: "artifact_share",
      description:
        "Share an artifact by link, or put its newest version behind the link it has: a copy goes to the owner's Aftermath account online, for anyone who has the link and signs in. Only when the owner asked for it in this chat. Answers with the link.",
      params: [{ name: "artifact", description: "The artifact's id.", required: true }],
      call: (input) => {
        const id = textOf(input, "artifact")?.trim() ?? "";
        return shares.share(id, turn.projectId).pipe(
          Effect.map((s) => ok(ARTIFACT_TOOL_COPY.shared(id, s.url, s.version))),
          Effect.catch(failure),
        );
      },
    },
    {
      name: "artifact_unshare",
      description: "Stop sharing an artifact: its link stops working and the online copy is deleted. The artifact stays.",
      params: [{ name: "artifact", description: "The artifact's id.", required: true }],
      call: (input) =>
        shares.unshare(textOf(input, "artifact")?.trim() ?? "", turn.projectId).pipe(
          Effect.map((a) => ok(ARTIFACT_TOOL_COPY.unshared(a))),
          Effect.catch(failure),
        ),
    },
    {
      name: "design_create",
      description:
        "Start a design: a canvas of screens the owner sees in Aftermath's side panel and can comment on. Use it whenever the owner asks for a design, a mockup or a flow. Name every screen you will draw first, then draw each with design_screen. Do not write the design into the project.",
      params: [
        { name: "title", description: `The design's name, at most ${ARTIFACT_TITLE_MAX} characters.`, required: true },
        { name: "screens", description: "The screens' names, one per line, in the order of the flow.", required: true },
        { name: "width", description: `Every screen's width in CSS pixels (default ${DESIGN_SIZE.width}, a phone; a desktop screen is about 1280).`, required: false },
        { name: "height", description: `Every screen's height in CSS pixels (default ${DESIGN_SIZE.height}).`, required: false },
      ],
      call: (input) => draw(undefined, input, { do: "plan", names: namesOf(input["screens"]), ...numbersOf(input, ["width", "height"]) }, "Started."),
    },
    {
      name: "design_screen",
      description:
        "Draw one screen of a design, or draw it again: html is the whole screen, as one self-contained HTML document at the screen's size, with inline CSS and no network (no CDN, web font or remote image). A new name adds a screen. Without html it renames, resizes, moves or hides a screen. Links between screens work in Play: <a href=\"payment.html\"> or data-go=\"payment\" on any element, with the other screen's id; data-go=\"back\" and data-go=\"restart\" too. Read the design's tweaks in the CSS (var(--accent, #1f5c44), [data-density=\"compact\"] .row). The changes of one turn are one version.",
      params: [
        { name: "design", description: "The design's id.", required: true },
        { name: "screen", description: "The screen's name or id.", required: true },
        { name: "html", description: "The whole screen, as one HTML document.", required: false },
        { name: "name", description: "A new name for the screen.", required: false },
        { name: "width", description: "Its width in CSS pixels.", required: false },
        { name: "height", description: "Its height in CSS pixels.", required: false },
        { name: "x", description: "Its left edge on the canvas (default beside the last screen).", required: false },
        { name: "y", description: "Its top edge on the canvas.", required: false },
        { name: "page", description: "The page it is on, by name or id (default the first; design_page makes one).", required: false },
        { name: "hidden", description: "true takes it off the canvas, out of Play and out of a build, and keeps it; false shows it again.", required: false, values: ["true", "false"] },
        NOTE_PARAM,
      ],
      call: (input) => {
        const html = textOf(input, "html");
        const name = textOf(input, "name");
        const hidden = flagOf(input, "hidden");
        return draw(
          textOf(input, "design"),
          input,
          {
            do: "screen",
            screen: textOf(input, "screen") ?? "",
            ...(html === undefined ? {} : { html }),
            ...(name === undefined ? {} : { name }),
            ...numbersOf(input, ["width", "height", "x", "y"]),
            ...textsOf(input, ["page"]),
            ...(hidden === undefined ? {} : { hidden }),
          },
          html === undefined ? "Changed the screen." : "Drawn.",
        );
      },
    },
    {
      name: "design_edit",
      description: "Change part of a drawn screen: old_text, exactly as it stands in the screen's HTML and there once, becomes new_text. Read the screen with artifact_read first.",
      params: [
        { name: "design", description: "The design's id.", required: true },
        { name: "screen", description: "The screen's name or id.", required: true },
        { name: "old_text", description: "The text to replace.", required: true },
        { name: "new_text", description: "What takes its place; empty removes it.", required: true },
        NOTE_PARAM,
      ],
      call: (input) =>
        draw(
          textOf(input, "design"),
          input,
          { do: "edit", screen: textOf(input, "screen") ?? "", oldText: rawOf(input, "old_text"), newText: rawOf(input, "new_text") },
          "Changed the screen.",
        ),
    },
    {
      name: "design_remove_screen",
      description: "Take a screen off a design. The versions before this one keep it.",
      params: [
        { name: "design", description: "The design's id.", required: true },
        { name: "screen", description: "The screen's name or id.", required: true },
        NOTE_PARAM,
      ],
      call: (input) => draw(textOf(input, "design"), input, { do: "remove", screen: textOf(input, "screen") ?? "" }, "Removed the screen."),
    },
    {
      name: "design_page",
      description:
        "Work on a design's pages: each is a canvas of its own, for another direction, another platform or another flow. Without page it adds one named name; with page it renames it, tidies its screens into rows (arrange), or removes it with its screens (remove). screens names the screens to draw there, as design_create does.",
      params: [
        { name: "design", description: "The design's id.", required: true },
        { name: "page", description: "The page to change, by name or id. Omit it to add one.", required: false },
        { name: "name", description: "The new page's name, or a new name for the page.", required: false },
        { name: "screens", description: "Names of screens to put on it, one per line.", required: false },
        { name: "width", description: "Those screens' width in CSS pixels.", required: false },
        { name: "height", description: "Those screens' height in CSS pixels.", required: false },
        { name: "arrange", description: "true puts the page's screens side by side again.", required: false, values: ["true", "false"] },
        { name: "remove", description: "true removes the page and its screens. The versions before this one keep them.", required: false, values: ["true", "false"] },
        NOTE_PARAM,
      ],
      call: (input) => {
        const design = textOf(input, "design");
        const page = textOf(input, "page");
        const name = textOf(input, "name");
        const names = namesOf(input["screens"]).filter((n) => n.trim() !== "");
        const at = page ?? name ?? "";
        if (page !== undefined && flagOf(input, "remove") === true) return draw(design, input, { do: "remove-page", page }, "Removed the page.");
        if (page !== undefined && flagOf(input, "arrange") === true) return draw(design, input, { do: "arrange", page }, "Arranged the page.");
        if (names.length > 0) return draw(design, input, { do: "plan", names, page: at, ...numbersOf(input, ["width", "height"]) }, "Added the screens.");
        return draw(design, input, { do: "page", ...(page === undefined ? {} : { page }), name: name ?? "" }, page === undefined ? "Added the page." : "Renamed the page.");
      },
    },
    {
      name: "design_tweak",
      description:
        "Give the owner a control over a value the whole design shares: an accent colour, the corner radius, the density, dark mode, a layout variant. They change it themselves, with no turn of yours, and every screen follows at once. Each screen's CSS reads it: var(--<id>, fallback) holds the value (a number with its unit, a toggle as 1 or 0), and the root element has data-<id>=\"value\" for choices and toggles ([data-dark=\"on\"] body {…}). Declare a few that matter, never one per element or for copy. With an id there is, it changes that one; value alone sets it. The owner's current values are in canvas.json: keep them.",
      params: [
        { name: "design", description: "The design's id.", required: true },
        { name: "tweak", description: "Its id and CSS name without --, such as accent.", required: true },
        { name: "kind", description: "What it is. Required for a new one.", required: false, values: ["color", "number", "choice", "toggle"] },
        { name: "label", description: "What the owner reads beside it (default from the id).", required: false },
        { name: "value", description: "Its value: #rrggbb, a number, one of the options, or on or off.", required: false },
        { name: "options", description: "A choice's values, one per line; for a colour, swatches to offer.", required: false },
        { name: "min", description: "A number's smallest value.", required: false },
        { name: "max", description: "A number's largest value.", required: false },
        { name: "step", description: "A number's step.", required: false },
        { name: "unit", description: "A number's CSS unit: px, rem, em, %, deg, ms, s, vh or vw.", required: false },
        { name: "remove", description: "true removes the tweak; the screens then use their fallback.", required: false, values: ["true", "false"] },
        NOTE_PARAM,
      ],
      call: (input) => {
        const tweak = textOf(input, "tweak") ?? "";
        if (flagOf(input, "remove") === true) return draw(textOf(input, "design"), input, { do: "remove-tweak", tweak }, "Removed the tweak.");
        const options = namesOf(input["options"]);
        return draw(
          textOf(input, "design"),
          input,
          { do: "tweak", tweak, ...textsOf(input, ["kind", "label", "value", "unit"]), ...(options.length === 0 ? {} : { options }), ...decimalsOf(input, ["min", "max", "step"]) },
          "Set the tweak.",
        );
      },
    },
    {
      name: "design_comments",
      description: "List a design's comments: number, screen, what each points at, every message, and whether it is resolved.",
      params: [{ name: "design", description: "The design's id.", required: true }],
      call: (input) =>
        commentsOf(input).pipe(
          Effect.map(({ comments: all }) =>
            ok(
              all.length === 0
                ? ARTIFACT_TOOL_COPY.noComments
                : all
                    .map((c) => `${c.number}. ${c.screenName}${c.target === null ? "" : `, ${targetText(c.target)}`}${c.resolved ? " (resolved)" : ""}\n${c.messages.map((m) => `   ${m.agent ?? "owner"}: ${m.text}`).join("\n")}`)
                    .join("\n"),
            ),
          ),
          Effect.catch(failure),
        ),
    },
    {
      name: "design_comment_update",
      description: "Reply under a comment on a design, or resolve or reopen it. A turn that a comment started needs no reply here: its last message is the reply. Resolve only what the owner asked you to resolve.",
      params: [
        { name: "design", description: "The design's id.", required: true },
        { name: "comment", description: "The comment's number.", required: true },
        { name: "reply", description: "What to say under it.", required: false },
        { name: "resolved", description: "true resolves it, false reopens it.", required: false, values: ["true", "false"] },
      ],
      call: (input) =>
        Effect.gen(function* () {
          const { id, comments: all } = yield* commentsOf(input);
          const comment = all.find((c) => c.number === wholeOf(input, "comment", 1));
          if (comment === undefined) return refused(ARTIFACT_TOOL_COPY.noComment);
          const reply = textOf(input, "reply");
          const resolved = String(input["resolved"] ?? "");
          if (reply !== undefined) yield* comments.reply(comment.id, yield* comments.agentOf(turn.threadId), reply);
          if (resolved === "true" || resolved === "false") yield* comments.resolve(comment.id, resolved === "true");
          return ok(ARTIFACT_TOOL_COPY.commented(id, comment.number));
        }).pipe(Effect.catch(failure)),
    },
    ]),
  };
};

export const artifactToolsProvider =
  (artifacts: ArtifactsShape, comments: DesignCommentsShape, shares: ArtifactSharesShape) =>
  (turn: ArtifactToolsTurn): ReadonlyArray<TurnToolServer> => {
    if (!artifactToolsAllowedFor(turn)) return [];
    const server = artifactToolServer(artifacts, comments, shares, turn);
    return [turn.cardTurn ? { ...server, tools: server.tools.filter((t) => CARD_TOOLS.includes(t.name)) } : server];
  };

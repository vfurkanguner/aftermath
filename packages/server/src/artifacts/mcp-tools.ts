import {
  type Artifact,
  ARTIFACT_ENTRY,
  ARTIFACT_NOTE_MAX,
  ARTIFACT_TITLE_MAX,
  artifactChangedMarker,
  type ArtifactFailed,
  artifactMarker,
  ARTIFACTS_SERVER_NAME,
  type TurnToolResult,
  type TurnToolServer,
  withSideRevealParam,
} from "@aftermath/contracts";
import { Effect } from "effect";
import type { TurnCaller } from "../chat/chat-service.js";
import type { ArtifactsShape } from "./service.js";

/*
 * The agents' artifact tools (`aftermath-artifacts`), the same for every agent: each adapter already
 * gives its agent the turn's in-process servers. On an owner's chat, scheduled ones included (they
 * only write to Aftermath's own data folder); never a card's turn, whose work is judged by its
 * diff, nor a remote non-owner's. An artifact opens in the side panel as it is published.
 */

export interface ArtifactToolsTurn {
  readonly threadId: string;
  readonly projectId: string;
  readonly caller: TurnCaller;
  readonly cardTurn: boolean;
}

export const artifactToolsAllowedFor = (turn: ArtifactToolsTurn): boolean => turn.caller !== "remote-non-owner" && !turn.cardTurn;

/** The most text one `artifact_read` returns; `offset` reads on. */
export const READ_MAX_CHARS = 100_000;
const TEXT_FILE = /\.(html?|css|m?js|json|svg|txt|md|csv|xml|map)$/i;

const ok = (text: string): TurnToolResult => ({ text, isError: false });
const refused = (text: string): TurnToolResult => ({ text, isError: true });

export const ARTIFACT_TOOL_COPY = {
  published: (a: Artifact) =>
    `${artifactMarker({ id: a.id, version: a.version })} Published "${a.title}", version ${a.version}. The owner sees it in the side panel. For a change, publish again with artifact "${a.id}".`,
  renamed: (a: Artifact) => `${artifactChangedMarker(a.id)} Renamed to "${a.title}".`,
  deleted: (a: Artifact) => `${artifactChangedMarker(a.id)} Deleted "${a.title}" and all its versions.`,
  none: "This project has no artifacts yet.",
  notFound: "There is no such artifact or version in this project. artifact_list lists them.",
  failed: "Aftermath could not reach its artifacts; try again.",
  noFile: (file: string, files: ReadonlyArray<string>) => `No file ${file} in this version. Its files: ${files.join(", ")}`,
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

const failure = (e: ArtifactFailed) => Effect.succeed(refused(e.reason === "not-found" ? ARTIFACT_TOOL_COPY.notFound : ARTIFACT_TOOL_COPY.failed));

export const artifactToolServer = (artifacts: Pick<ArtifactsShape, "publish" | "list" | "read" | "rename" | "remove">, turn: ArtifactToolsTurn): TurnToolServer => ({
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
        { name: "file", description: `The file to read (default ${ARTIFACT_ENTRY}).`, required: false },
        { name: "version", description: "The version to read (default the newest).", required: false },
        { name: "offset", description: "The character to start from, to read on in a long file (default 0).", required: false },
      ],
      call: (input) => {
        const file = textOf(input, "file")?.trim() ?? ARTIFACT_ENTRY;
        const offset = wholeOf(input, "offset", 0) ?? 0;
        const given = input["version"];
        const version = wholeOf(input, "version", 1);
        if (version === undefined && given !== undefined && given !== "") return Effect.succeed(refused(ARTIFACT_TOOL_COPY.notFound));
        return artifacts.read(turn.projectId, textOf(input, "artifact")?.trim() ?? "", version, file).pipe(
          Effect.map((r) => {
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
        artifacts.remove(turn.projectId, textOf(input, "artifact")?.trim() ?? "").pipe(
          Effect.map((a) => ok(ARTIFACT_TOOL_COPY.deleted(a))),
          Effect.catch(failure),
        ),
    },
  ]),
});

export const artifactToolsProvider =
  (artifacts: ArtifactsShape) =>
  (turn: ArtifactToolsTurn): ReadonlyArray<TurnToolServer> =>
    artifactToolsAllowedFor(turn) ? [artifactToolServer(artifacts, turn)] : [];

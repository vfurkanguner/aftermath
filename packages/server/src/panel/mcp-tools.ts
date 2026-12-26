import { PANEL_SERVER_NAME, PANEL_TABS, type PanelCommand, panelMarker, type PanelTab, type TurnToolServer } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import type { ArtifactsShape } from "../artifacts/service.js";
import type { TurnCaller } from "../chat/chat-service.js";
import { isWellFormed } from "../editor/paths.js";
import * as notes from "../notes/store.js";
import { ok, refused, whole, word } from "./tool-input.js";

/*
 * The agents' tools for the side panel itself (`aftermath-panel`), on an owner's chat: open it on
 * any tab, and on one file, note or artifact; close it; close a tab. The panel is the window's, so
 * the window acts on the result (contracts `panel-tools.ts`): in the chat the owner is looking at,
 * it happens at once; in another chat, that chat's own panel changes and nothing takes their focus.
 *
 * A Terminal tab is never closed from here: closing it ends the owner's shell and what runs in it.
 */

export interface PanelToolsTurn {
  readonly projectId: string;
  readonly caller: TurnCaller;
  readonly cardTurn: boolean;
}

export const panelToolsAllowedFor = (turn: PanelToolsTurn): boolean => turn.caller !== "remote-non-owner" && !turn.cardTurn;

const CLOSABLE = PANEL_TABS.filter((t) => t !== "terminal");
const PATH_MAX = 1_000;

export const PANEL_TOOL_COPY = {
  badTab: `tab must be one of ${PANEL_TABS.join(", ")}.`,
  notClosable: `tab must be one of ${CLOSABLE.join(", ")}. A Terminal tab is the owner's own shell: they close it.`,
  badFile: "item must be a file's path inside this chat's folder, on one line.",
  noItem: (tab: string) => `The ${tab} tab takes no item.`,
  noNote: "There is no such note in this project or among the Global ones. note_list lists them.",
  noArtifact: "There is no such artifact or version in this project. artifact_list lists them.",
  opened: (tab: string) => `Asked the owner's window to show the ${tab} tab in the side panel. If they are in another chat, it shows when they come back to this one.`,
  closed: "Asked the owner's window to close the side panel. If they are in another chat, it stays as it is.",
  fileAsked: (what: string, file: string) => `Asked the owner's window to ${what} ${file} in this chat's Editor, if it is open there. A file with unsaved changes is never closed without the owner.`,
  tabClosed: (tab: string) => `Asked the owner's window to close this chat's ${tab} tab. A tab with unsaved changes stays open.`,
} as const;

/** The file an argument names, in the checkout; null for no such path. The Editor's own RPCs confine it. */
const fileOf = (item: string | undefined): string | null => {
  const file = item?.replace(/^\.\//, "");
  return file === undefined || file.length > PATH_MAX || !isWellFormed(file) || file === "" ? null : file;
};

const tabOf = (v: string | undefined): PanelTab | undefined => PANEL_TABS.find((t) => t === v);

export const panelToolServer = (opts: { readonly sql: SqlClient.SqlClient; readonly artifacts: Pick<ArtifactsShape, "get"> }, turn: PanelToolsTurn): TurnToolServer => {
  const done = (command: PanelCommand, text: string) => ok(`${panelMarker(command)} ${text}`);
  return {
    name: PANEL_SERVER_NAME,
    tools: [
      {
        name: "panel_open",
        description:
          "Open Aftermath's side panel, beside this chat, on a tab, so the owner sees it: terminal, device, tasks, history, browser, editor (a file), changes (the diff), notes, metrics or artifacts. Use it to show something that is already there; browser_open, device_open and artifact_publish open their own tab by themselves.",
        params: [
          { name: "tab", description: "The tab to show.", required: true, values: [...PANEL_TABS] },
          { name: "item", description: "What it shows: a file's path for editor, a note's id for notes, an artifact's id for artifacts. Omit it for the tab as it is.", required: false },
          { name: "line", description: "editor: the line to go to.", required: false },
          { name: "version", description: "artifacts: the version to show (default the newest).", required: false },
        ],
        call: (input) =>
          Effect.gen(function* () {
            const tab = tabOf(word(input, "tab"));
            if (tab === undefined) return refused(PANEL_TOOL_COPY.badTab);
            const item = word(input, "item");
            if (item === undefined) return done({ do: "open", tab }, PANEL_TOOL_COPY.opened(tab));
            if (tab === "editor") {
              const file = fileOf(item);
              if (file === null) return refused(PANEL_TOOL_COPY.badFile);
              const line = whole(input, "line", 1);
              return done({ do: "open", tab, item: file, ...(line === undefined ? {} : { line }) }, PANEL_TOOL_COPY.opened(tab));
            }
            if (tab === "notes") {
              const note = Option.getOrUndefined(yield* notes.get(item).pipe(Effect.provideService(SqlClient.SqlClient, opts.sql), Effect.orElseSucceed(() => Option.none())));
              if (note === undefined || (note.projectId !== null && note.projectId !== turn.projectId)) return refused(PANEL_TOOL_COPY.noNote);
              return done({ do: "open", tab, item, ...(note.projectId === null ? { global: true as const } : {}) }, PANEL_TOOL_COPY.opened(tab));
            }
            if (tab === "artifacts") {
              const detail = yield* opts.artifacts.get(item).pipe(Effect.orElseSucceed(() => null));
              const version = whole(input, "version", 1);
              if (detail === null || detail.artifact.projectId !== turn.projectId) return refused(PANEL_TOOL_COPY.noArtifact);
              if (version !== undefined && !detail.versions.some((v) => v.version === version)) return refused(PANEL_TOOL_COPY.noArtifact);
              return done({ do: "open", tab, item, ...(version === undefined ? {} : { version }) }, PANEL_TOOL_COPY.opened(tab));
            }
            return refused(PANEL_TOOL_COPY.noItem(tab));
          }),
      },
      {
        name: "panel_close",
        description: "Close Aftermath's side panel, to give the chat the room. Its tabs stay as they are for the next time it opens.",
        params: [],
        call: () => Effect.succeed(done({ do: "close" }, PANEL_TOOL_COPY.closed)),
      },
      {
        name: "panel_close_tab",
        description: "Close this chat's tab of one kind in Aftermath's side panel, once it is no longer needed.",
        params: [{ name: "tab", description: "The tab to close.", required: true, values: CLOSABLE }],
        call: (input) => {
          const tab = tabOf(word(input, "tab"));
          return Effect.succeed(tab === undefined || tab === "terminal" ? refused(PANEL_TOOL_COPY.notClosable) : done({ do: "close-tab", tab }, PANEL_TOOL_COPY.tabClosed(tab)));
        },
      },
      {
        name: "panel_editor",
        description:
          "Save the owner's unsaved changes to a file open in this chat's Editor tab, or close it there. To change, create, rename or delete a file use your own file tools: the Editor shows the change at once.",
        params: [
          { name: "action", description: "save or close.", required: true, values: ["save", "close"] },
          { name: "file", description: "The file's path in this chat's folder.", required: true },
        ],
        call: (input) => {
          const action = word(input, "action");
          const file = fileOf(word(input, "file"));
          if (action !== "save" && action !== "close") return Effect.succeed(refused("action must be save or close."));
          if (file === null) return Effect.succeed(refused(PANEL_TOOL_COPY.badFile));
          return Effect.succeed(done({ do: action === "save" ? "save-file" : "close-file", item: file }, PANEL_TOOL_COPY.fileAsked(action, file)));
        },
      },
    ],
  };
};

export const panelToolsProvider =
  (opts: { readonly sql: SqlClient.SqlClient; readonly artifacts: Pick<ArtifactsShape, "get"> }) =>
  (turn: PanelToolsTurn): ReadonlyArray<TurnToolServer> =>
    panelToolsAllowedFor(turn) ? [panelToolServer(opts, turn)] : [];

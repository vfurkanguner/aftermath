import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ArtifactDetail, ArtifactFailed, panelEffectOf, READ_ONLY_TOOLS } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import { NOTE_READ_MAX_CHARS, NOTE_TOOL_COPY, notesToolsProvider } from "../notes/mcp-tools.js";
import * as notes from "../notes/store.js";
import { PANEL_TOOL_COPY, panelToolsProvider } from "./mcp-tools.js";

/** The agents' side panel and note tools, against the real database. */

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "panel-tools-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Call = (name: string, input?: Record<string, unknown>) => Effect.Effect<{ text: string; isError: boolean }>;
const run = <A>(body: (env: { call: Call; mine: string; other: string }) => Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const mine = (yield* Projects.insertOrGet({ name: "mine", path: join(dir, "mine") })).id;
      const other = (yield* Projects.insertOrGet({ name: "other", path: join(dir, "other") })).id;
      const artifacts = {
        get: (id: string) =>
          id === "a1" || id === "theirs"
            ? Effect.succeed({ artifact: { id, projectId: id === "a1" ? mine : other, version: 2 }, versions: [{ version: 2 }, { version: 1 }] } as unknown as ArtifactDetail)
            : Effect.fail(new ArtifactFailed({ reason: "not-found" })),
      };
      const turn = { projectId: mine, caller: "local" as const, cardTurn: false };
      const tools = [...panelToolsProvider({ sql, artifacts })(turn), ...notesToolsProvider(sql)(turn)].flatMap((s) => s.tools);
      return yield* body({ call: (name, input = {}) => tools.find((t) => t.name === name)!.call(input), mine, other });
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
const effect = (text: string) => panelEffectOf("Tool", text, false);
const idOf = (text: string): string => {
  const e = effect(text);
  if (e?.type !== "note") throw new Error(`no note in: ${text}`);
  return e.id;
};
const versionOf = (text: string): number => Number(/version (\d+)/.exec(text)![1]);

test("only an owner's chat gets them: never a card's turn or a remote non-owner's", () => {
  const sql = undefined as unknown as SqlClient.SqlClient;
  for (const provider of [panelToolsProvider({ sql, artifacts: {} as never }), notesToolsProvider(sql)]) {
    expect(provider({ projectId: "p", caller: "local", cardTurn: false })).toHaveLength(1);
    expect(provider({ projectId: "p", caller: "local", cardTurn: true })).toEqual([]);
    expect(provider({ projectId: "p", caller: "remote-non-owner", cardTurn: false })).toEqual([]);
  }
});

test("what changes the owner's things is never pre-approved as a read", () => {
  for (const t of ["notes__note_create", "notes__note_update", "notes__note_pin", "notes__note_archive", "artifacts__artifact_publish", "artifacts__artifact_delete", "artifacts__artifact_restore", "artifacts__artifact_rename", "panel__panel_editor"]) {
    expect(READ_ONLY_TOOLS, t).not.toContain(`mcp__aftermath-${t}`);
  }
});

test("panel_open names the tab and its item; what is not this project's is refused", () =>
  run(({ call, other }) =>
    Effect.gen(function* () {
      expect(effect((yield* call("panel_open", { tab: "tasks" })).text)).toEqual({ type: "panel", command: { do: "open", tab: "tasks" } });
      expect(effect((yield* call("panel_open", { tab: "editor", item: "./src/a.ts", line: "7" })).text)).toEqual({ type: "panel", command: { do: "open", tab: "editor", item: "src/a.ts", line: 7 } });
      expect(effect((yield* call("panel_open", { tab: "artifacts", item: "a1", version: 1 })).text)).toEqual({ type: "panel", command: { do: "open", tab: "artifacts", item: "a1", version: 1 } });
      const global = yield* notes.create(null, "g", "");
      expect(effect((yield* call("panel_open", { tab: "notes", item: global })).text)).toEqual({ type: "panel", command: { do: "open", tab: "notes", item: global, global: true } });

      const theirs = yield* notes.create(other, "t", "");
      expect(yield* call("panel_open", { tab: "notes", item: theirs })).toEqual({ text: PANEL_TOOL_COPY.noNote, isError: true });
      for (const input of [{ item: "theirs" }, { item: "nope" }, { item: "a1", version: 9 }]) expect((yield* call("panel_open", { tab: "artifacts", ...input })).isError).toBe(true);
      for (const item of ["/etc/passwd", "../x", "a/../../x", ".git/config", "a\0b"]) expect(yield* call("panel_open", { tab: "editor", item }), item).toEqual({ text: PANEL_TOOL_COPY.badFile, isError: true });
      expect((yield* call("panel_open", { tab: "nope" })).isError).toBe(true);
      expect((yield* call("panel_open", { tab: "tasks", item: "x" })).isError).toBe(true);
    }),
  ));

test("panel_close, panel_close_tab and panel_editor; the owner's terminal is never closed", () =>
  run(({ call }) =>
    Effect.gen(function* () {
      expect(effect((yield* call("panel_close")).text)).toEqual({ type: "panel", command: { do: "close" } });
      expect(effect((yield* call("panel_close_tab", { tab: "browser" })).text)).toEqual({ type: "panel", command: { do: "close-tab", tab: "browser" } });
      expect(yield* call("panel_close_tab", { tab: "terminal" })).toEqual({ text: PANEL_TOOL_COPY.notClosable, isError: true });
      expect(effect((yield* call("panel_editor", { action: "save", file: "a.ts" })).text)).toEqual({ type: "panel", command: { do: "save-file", item: "a.ts" } });
      expect((yield* call("panel_editor", { action: "delete", file: "a.ts" })).isError).toBe(true);
      expect((yield* call("panel_editor", { action: "save", file: "../a.ts" })).isError).toBe(true);
    }),
  ));

test("a note is written, found, read, edited in each way, pinned, archived and restored", () =>
  run(({ call, mine }) =>
    Effect.gen(function* () {
      const id = idOf((yield* call("note_create", { title: "Plan", body: "one\ntwo" })).text);
      const global = idOf((yield* call("note_create", { title: "Everywhere", scope: "global" })).text);
      expect((yield* notes.list(mine)).map((n) => n.id)).toEqual([id]);
      expect((yield* notes.list(null)).map((n) => n.id)).toEqual([global]);
      expect((yield* call("note_list")).text.split("\n")).toHaveLength(2);
      expect((yield* call("note_list", { query: "TWO plan" })).text).toContain(id);

      expect((yield* call("note_update", { note: id, old_text: "two", new_text: "three $& $1" })).isError).toBe(false);
      expect((yield* call("note_update", { note: id, append: "four", title: "" })).isError).toBe(false);
      expect((yield* call("note_update", { note: id, title: "New plan" })).isError).toBe(false);
      const read = yield* call("note_read", { note: id });
      expect(read.text).toContain('"New plan"');
      expect(read.text).toContain("one\nthree $& $1\nfour");
      expect((yield* call("note_update", { note: id, body: "all new", version: versionOf(read.text) })).isError).toBe(false);
      expect((yield* call("note_read", { note: id })).text).toContain("all new");

      yield* call("note_pin", { note: id });
      expect((yield* call("note_list")).text).toContain("project, pinned");
      yield* call("note_archive", { note: id });
      expect((yield* call("note_list")).text).not.toContain(id);
      expect((yield* call("note_list", { archived: "true" })).text).toContain(id);
      expect(yield* call("note_update", { note: id, append: "x" })).toEqual({ text: NOTE_TOOL_COPY.archived, isError: true });
      yield* call("note_archive", { note: id, archived: "false" });
      expect((yield* call("note_list")).text).toContain(id);
    }),
  ));

test("the owner's text is never written over: an older version, no version or an unclear change saves nothing", () =>
  run(({ call }) =>
    Effect.gen(function* () {
      const created = yield* call("note_create", { title: "n", body: "same same" });
      const id = idOf(created.text);
      const cases: [Record<string, unknown>, string][] = [
        [{ body: "x", version: versionOf(created.text) - 1 }, NOTE_TOOL_COPY.stale],
        [{ body: "x" }, NOTE_TOOL_COPY.needsVersion],
        [{ body: "" }, NOTE_TOOL_COPY.needsVersion],
        [{ old_text: "same", new_text: "x" }, NOTE_TOOL_COPY.manyMatches],
        [{ old_text: "gone", new_text: "x" }, NOTE_TOOL_COPY.noMatch],
        [{ old_text: "same same", append: "x" }, NOTE_TOOL_COPY.oneChange],
        [{}, NOTE_TOOL_COPY.oneChange],
      ];
      for (const [input, text] of cases) expect(yield* call("note_update", { note: id, ...input }), text).toEqual({ text, isError: true });
      expect((yield* call("note_read", { note: id })).text).toContain("same same");
    }),
  ));

test("another project's notes can be neither listed, read nor changed", () =>
  run(({ call, other }) =>
    Effect.gen(function* () {
      const theirs = yield* notes.create(other, "secret plan", "body");
      expect((yield* call("note_list", { query: "secret" })).text).not.toContain(theirs);
      for (const [name, input] of [["note_read", {}], ["note_update", { append: "x" }], ["note_pin", {}], ["note_archive", {}]] as const) {
        expect(yield* call(name, { note: theirs, ...input }), name).toEqual({ text: NOTE_TOOL_COPY.notFound, isError: true });
      }
    }),
  ));

test("a long note is read in parts", () =>
  run(({ call }) =>
    Effect.gen(function* () {
      const id = idOf((yield* call("note_create", { title: "l", body: `${"a".repeat(NOTE_READ_MAX_CHARS)}END` })).text);
      const head = yield* call("note_read", { note: id });
      expect(head.text).toContain(`offset ${NOTE_READ_MAX_CHARS}`);
      expect(head.text).not.toContain("END");
      expect((yield* call("note_read", { note: id, offset: String(NOTE_READ_MAX_CHARS) })).text).toContain("END");
    }),
  ));

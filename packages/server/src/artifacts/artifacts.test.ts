import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ARTIFACT_MAX_FILES, artifactOfToolResult, DB_FILE, DEFAULT_CLAUDE_ACCOUNT_ID, designNoteOf, NotFound, panelEffectOf, parseWhiteboard, PRINT_A4, type PrintPaper, ThreadBusy, parseWorkbook, unzipOf, writeXlsx } from "@aftermath/contracts";
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, Layer, PubSub, Stream } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { sheetChange } from "./sheet-tools.js";
import { pdfWork } from "../pdf/pdf.js";
import { whiteboardChange } from "./whiteboard-tools.js";
import { dbLayer } from "../db/client.js";
import { migrations } from "../db/migrations.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import type { ThreadActivity } from "../chat/chat-service.js";
import { besideIn, type DesignCommentsShape, makeDesignComments } from "./comments.js";
import { DESIGN_COPY } from "./design.js";
import { ARTIFACT_TOOL_COPY, artifactToolsProvider, type ArtifactToolsTurn, READ_MAX_CHARS } from "./mcp-tools.js";
import { type DesignStickiesShape, makeDesignStickies } from "./stickies.js";
import { samplePdf } from "../test-support/sample-pdf.js";
import type { Drawing } from "./printer.js";
import { type DesignLiveShape, makeDesignLive } from "./live.js";
import { ARTIFACT_COPY, ARTIFACTS_DIR, type ArtifactsShape, makeArtifacts } from "./service.js";
import { type ArtifactSharesShape, makeArtifactShares } from "./shares.js";
import { SOURCE_COPY } from "./source.js";

/** Artifacts: migration 0098, publishing and its confinement, versions, the agents' tools. */

let dataDir: string;
let project: string;
beforeEach(() => {
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), "artifacts-data-")));
  project = realpathSync(mkdtempSync(join(tmpdir(), "artifacts-project-")));
});
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
});

interface Env {
  readonly artifacts: ArtifactsShape;
  readonly comments: DesignCommentsShape;
  readonly shares: ArtifactSharesShape;
  /** What the chat was asked: agent switches and messages, in order. */
  readonly chat: { readonly calls: string[]; busy: boolean; down: boolean; readonly ended: PubSub.PubSub<ThreadActivity> };
  readonly projectId: string;
  readonly sql: SqlClient.SqlClient;
  /** Pages the desktop was asked to print; it answers with a PDF of one page a call. */
  readonly printed: { url: string; paper: PrintPaper }[];
  /** Pictures it was asked for; each is the page's own text. */
  readonly drawn: Drawing[];
  readonly live: DesignLiveShape;
  readonly stickies: DesignStickiesShape;
  readonly granted: { projectId: string; dir: string; entry: string }[];
  /** Calls a tool as an owner chat's turn would. */
  readonly tool: (name: string, input: Record<string, unknown>, projectId?: string, turnId?: string) => Effect.Effect<{ text: string; isError: boolean; image?: { data: string } }>;
}

const run = <A>(body: (env: Env) => Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { id: projectId } = yield* Projects.insertOrGet({ name: "p", path: project });
      yield* Threads.insert({ id: "t1", projectId, title: "t", agent: "claude", model: "m", permissionMode: "ask", accountId: DEFAULT_CLAUDE_ACCOUNT_ID });
      const granted: Env["granted"] = [];
      const printed: Env["printed"] = [];
      const drawn: Env["drawn"] = [];
      const live = makeDesignLive();
      const artifacts = makeArtifacts({
        changed: live.changed,
        dataDir,
        sql,
        renders: { grantArtifact: (p, dir, entry) => (granted.push({ projectId: p, dir, entry }), "/frame/x/index.html") },
        printer: (url, paper) => {
          printed.push({ url, paper });
          const { dir, entry } = granted.at(-1)!;
          const text = readFileSync(join(dir, entry), "utf8").replace(/<[^>]+>/g, "");
          return Promise.resolve(text.includes("blank") ? null : samplePdf([[text]]));
        },
        drawer: (_url, drawing) => {
          drawn.push(drawing);
          const { dir, entry } = granted.at(-1)!;
          return Promise.resolve(drawing.selector === "#nope" ? null : Buffer.from(`${drawing.as} of ${readFileSync(join(dir, entry), "utf8")}`));
        },
      });
      const chat: Env["chat"] = { calls: [], busy: false, down: false, ended: yield* PubSub.unbounded<ThreadActivity>() };
      const comments = yield* makeDesignComments({
        sql,
        artifacts,
        chat: {
          getAgents: () => [{ id: "codex", models: [{ id: "gpt" }] }] as never,
          activity: Stream.fromPubSub(chat.ended),
          setAgent: (_id, p) => (chat.calls.push(`agent ${p.agent}`), Threads.setModel("t1", p.model, null).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.as({} as never))),
          sendMessage: (threadId, text) =>
            chat.down ? Effect.fail(new NotFound({ what: "thread", id: threadId })) : chat.busy ? Effect.fail(new ThreadBusy({ threadId })) : Effect.sync(() => (chat.calls.push(text), { turnId: "x" })),
          queueMessage: (_id, text) => Effect.sync(() => (chat.calls.push(`queued ${text}`), { id: "q" })),
        },
      });
      // No account is signed in (`shares.test.ts` has the ones that are).
      const stickies = makeDesignStickies({ sql, artifacts });
      const shares = makeArtifactShares({ sql, artifacts, stickies, request: () => Effect.succeed(undefined) });
      const tool: Env["tool"] = (name, input, p = projectId, turnId = "turn-1") => {
        const turn: ArtifactToolsTurn = { threadId: "t1", turnId, projectId: p, caller: "local", cardTurn: false };
        return artifactToolsProvider(artifacts, comments, shares, live)(turn)[0]!.tools.find((t) => t.name === name)!.call(input);
      };
      return yield* body({ live, stickies, artifacts, comments, shares, chat, projectId, sql, granted, printed, drawn, tool });
    }).pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie),
  );

const at = (...parts: string[]) => join(dataDir, ARTIFACTS_DIR, ...parts);

test("0098 is the next migration after 0097 and keeps the rows of a database made before it", async () => {
  const keys = Object.keys(migrations);
  expect(keys[keys.indexOf("0097_thread_shared") + 1]).toBe("0098_artifacts");
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < "0098"));
  await Effect.runPromise(
    Projects.insertOrGet({ name: "p", path: project }).pipe(
      Effect.provide(Layer.provideMerge(SqliteMigrator.layer({ loader: Migrator.fromRecord(earlier) }), SqliteClient.layer({ filename: join(dataDir, DB_FILE) }))),
      Effect.scoped,
      Effect.orDie,
    ),
  );
  await run(({ artifacts, projectId, sql }) =>
    Effect.gen(function* () {
      expect(yield* sql`SELECT id FROM projects WHERE path = ${project}`).toHaveLength(1);
      expect(yield* artifacts.list(projectId)).toEqual([]);
      expect(yield* artifacts.list()).toEqual([]);
    }),
  );
});

test("html becomes version 1, a second publish version 2; both stay, and nothing is written to the project", () =>
  run(({ artifacts, tool, granted, projectId }) =>
    Effect.gen(function* () {
      const first = yield* tool("artifact_publish", { title: "  Slow \n tests ", html: "<h1>one</h1>" });
      expect(first.isError).toBe(false);
      const ref = artifactOfToolResult(first.text)!;
      expect(ref.version).toBe(1);
      const second = yield* tool("artifact_publish", { artifact: ref.id, html: "<h1>two</h1>", note: "Shorter" });
      expect(artifactOfToolResult(second.text)).toEqual({ id: ref.id, version: 2 });

      const detail = yield* artifacts.get(ref.id);
      expect(detail.artifact).toMatchObject({ title: "Slow tests", kind: "page", version: 2, threadId: "t1", projectId, agent: "claude" });
      expect(detail.versions.map((v) => [v.version, v.note])).toEqual([[2, "Shorter"], [1, ""]]);
      expect(readFileSync(at(ref.id, "v1", "index.html"), "utf8")).toBe("<h1>one</h1>");
      expect(readFileSync(at(ref.id, "v2", "index.html"), "utf8")).toBe("<h1>two</h1>");
      expect(readdirSync(at(ref.id)).sort(), "no partial folder is left").toEqual(["v1", "v2"]);
      expect(readdirSync(project)).toEqual([]);

      yield* artifacts.grant(ref.id, 1);
      expect(granted).toEqual([{ projectId, dir: at(ref.id, "v1"), entry: "index.html" }]);
      expect(yield* Effect.flip(artifacts.grant(ref.id, 3))).toMatchObject({ reason: "not-found" });
    }),
  ));

test("publishes made at the same time each get their own version", () =>
  run(({ artifacts, tool }) =>
    Effect.gen(function* () {
      const { id } = artifactOfToolResult((yield* tool("artifact_publish", { title: "a", html: "0" })).text)!;
      const all = yield* Effect.all([1, 2, 3, 4].map((n) => tool("artifact_publish", { artifact: id, html: String(n) })), { concurrency: "unbounded" });
      expect(all.map((r) => artifactOfToolResult(r.text)?.version).sort()).toEqual([2, 3, 4, 5]);
      expect((yield* artifacts.get(id)).versions).toHaveLength(5);
    }),
  ));

test("a folder takes its files, never dotfiles, node_modules or symlinks", async () => {
  mkdirSync(join(project, "page", "img"), { recursive: true });
  mkdirSync(join(project, "page", "node_modules"));
  writeFileSync(join(project, "secret.txt"), "secret");
  writeFileSync(join(project, "page", "index.html"), "<img src=img/a.svg>");
  writeFileSync(join(project, "page", "img", "a.svg"), "<svg/>");
  writeFileSync(join(project, "page", ".env"), "KEY=1");
  writeFileSync(join(project, "page", "node_modules", "x.js"), "x");
  symlinkSync(join(project, "secret.txt"), join(project, "page", "link.txt"));
  symlinkSync(project, join(project, "page", "up"));
  await run(({ artifacts, tool, projectId }) =>
    Effect.gen(function* () {
      const { id } = artifactOfToolResult((yield* tool("artifact_publish", { title: "p", path: "page" })).text)!;
      expect((yield* artifacts.read(projectId, id, undefined, "index.html")).files).toEqual(["img/a.svg", "index.html"]);
    }),
  );
});

test("one html file is published alone, as index.html", async () => {
  writeFileSync(join(project, "report.html"), "<p>r</p>");
  writeFileSync(join(project, "other.txt"), "not published");
  await run(({ artifacts, tool, projectId }) =>
    Effect.gen(function* () {
      const { id } = artifactOfToolResult((yield* tool("artifact_publish", { title: "r", path: join(project, "report.html") })).text)!;
      const r = yield* artifacts.read(projectId, id, undefined, "index.html");
      expect(r.files).toEqual(["index.html"]);
      expect(Buffer.from(r.bytes!).toString()).toBe("<p>r</p>");
    }),
  );
});

test("a path outside the chat's folder, by any route, and unusable sources are refused; nothing is stored", async () => {
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "artifacts-outside-")));
  try {
    writeFileSync(join(outside, "x.html"), "outside");
    symlinkSync(join(outside, "x.html"), join(project, "link.html"));
    symlinkSync(outside, join(project, "linkdir"));
    mkdirSync(join(project, ".aftermath", "wt"), { recursive: true });
    writeFileSync(join(project, ".aftermath", "wt", "card.html"), "a card's");
    writeFileSync(join(project, "a.txt"), "text");
    writeFileSync(join(project, "index.html"), "root");
    mkdirSync(join(project, "empty"));
    mkdirSync(join(project, "many"));
    writeFileSync(join(project, "many", "index.html"), "");
    for (let i = 0; i < ARTIFACT_MAX_FILES; i++) writeFileSync(join(project, "many", `f${i}.txt`), "");
    const cases: [string, string][] = [
      [join(outside, "x.html"), SOURCE_COPY.outside],
      ["../x.html", SOURCE_COPY.outside],
      ["link.html", SOURCE_COPY.outside],
      ["linkdir/x.html", SOURCE_COPY.outside],
      [".aftermath/wt/card.html", SOURCE_COPY.outside],
      ["nope.html", SOURCE_COPY.missing],
      ["a.txt", SOURCE_COPY.notHtml],
      [".", SOURCE_COPY.root],
      ["empty", SOURCE_COPY.noEntry],
      ["many", SOURCE_COPY.tooMany],
    ];
    await run(({ artifacts, tool, projectId }) =>
      Effect.gen(function* () {
        for (const [path, text] of cases) expect(yield* tool("artifact_publish", { title: "x", path }), path).toEqual({ text, isError: true });
        expect(yield* tool("artifact_publish", { title: "x" })).toEqual({ text: ARTIFACT_COPY.oneSource, isError: true });
        expect(yield* tool("artifact_publish", { title: "x", path: "index.html", html: "y" })).toEqual({ text: ARTIFACT_COPY.oneSource, isError: true });
        expect(yield* tool("artifact_publish", { html: "y" })).toEqual({ text: ARTIFACT_COPY.noTitle, isError: true });
        expect(yield* tool("artifact_publish", { artifact: "nope", html: "y" })).toEqual({ text: ARTIFACT_COPY.notFound, isError: true });
        expect(yield* artifacts.list(projectId)).toEqual([]);
      }),
    );
    expect(existsSync(at())).toBe(false);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("another project's agent can neither read nor change an artifact", () =>
  run(({ tool }) =>
    Effect.gen(function* () {
      const { id } = artifactOfToolResult((yield* tool("artifact_publish", { title: "a", html: "x" })).text)!;
      const other = yield* Projects.insertOrGet({ name: "q", path: join(project, "q") });
      expect((yield* tool("artifact_read", { artifact: id }, other.id)).isError).toBe(true);
      expect(yield* tool("artifact_publish", { artifact: id, html: "y" }, other.id)).toEqual({ text: ARTIFACT_COPY.notFound, isError: true });
      expect((yield* tool("artifact_list", {}, other.id)).text).not.toContain(id);
    }),
  ));

test("artifact_read: the newest by default, an older version, a long file in parts; never a path out of the version", () =>
  run(({ tool }) =>
    Effect.gen(function* () {
      const long = "a".repeat(READ_MAX_CHARS) + "THE END";
      const { id } = artifactOfToolResult((yield* tool("artifact_publish", { title: "a", html: "first" })).text)!;
      yield* tool("artifact_publish", { artifact: id, html: long });
      expect((yield* tool("artifact_read", { artifact: id, version: "1" })).text).toContain("first");
      const head = yield* tool("artifact_read", { artifact: id });
      expect(head.text).toContain(`offset ${READ_MAX_CHARS}`);
      expect(head.text).not.toContain("THE END");
      expect((yield* tool("artifact_read", { artifact: id, offset: READ_MAX_CHARS })).text).toContain("THE END");
      for (const file of ["../v1/index.html", "/etc/passwd", "nope.css"]) expect((yield* tool("artifact_read", { artifact: id, file })).isError, file).toBe(true);
      for (const version of [9, "x", 0]) expect((yield* tool("artifact_read", { artifact: id, version })).isError, String(version)).toBe(true);
    }),
  ));

test("a deleted chat leaves its artifacts; a removed project takes them, and the sweep removes only their folders", () =>
  run(({ artifacts, tool, projectId, sql }) =>
    Effect.gen(function* () {
      const { id } = artifactOfToolResult((yield* tool("artifact_publish", { title: "a", html: "x" })).text)!;
      yield* sql`DELETE FROM threads WHERE id = 't1'`;
      expect((yield* artifacts.get(id)).artifact.threadId).toBeNull();
      mkdirSync(at("not-ours"));
      yield* artifacts.sweep;
      expect(existsSync(at(id))).toBe(true);
      yield* sql`DELETE FROM projects WHERE id = ${projectId}`;
      expect(yield* sql`SELECT * FROM artifact_versions`).toEqual([]);
      yield* artifacts.sweep;
      expect(readdirSync(at())).toEqual(["not-ours"]);
    }),
  ));

test("owner chats get the tools, with every agent; a card's turn only reads, a remote non-owner has none", () =>
  run(({ live, artifacts, comments, shares, tool, sql, projectId }) =>
    Effect.gen(function* () {
      const provider = artifactToolsProvider(artifacts, comments, shares, live);
      const turn: ArtifactToolsTurn = { threadId: "t1", turnId: "turn-1", projectId, caller: "local", cardTurn: false };
      expect(provider(turn).map((s) => s.name)).toEqual(["aftermath-artifacts"]);
      expect(provider({ ...turn, cardTurn: true })[0]!.tools.map((t) => t.name), "a card only reads the design it builds").toEqual(["artifact_read"]);
      expect(provider({ ...turn, caller: "remote-non-owner" })).toEqual([]);
      expect(provider(turn)[0]!.tools[0]!.params.map((p) => p.name)).toEqual(["title", "html", "path", "artifact", "note", "show"]);

      // The chat's agent signs each version: Codex changes what Claude made.
      const { id } = artifactOfToolResult((yield* tool("artifact_publish", { title: "a", html: "x" })).text)!;
      yield* sql`UPDATE threads SET agent = 'codex' WHERE id = 't1'`;
      yield* tool("artifact_publish", { artifact: id, html: "y" });
      expect((yield* artifacts.get(id)).versions.map((v) => v.agent)).toEqual(["codex", "claude"]);
    }),
  ));

test("rename, restore and delete: a restored version is a new one; a deleted artifact leaves no row or file", () =>
  run(({ artifacts, tool, projectId }) =>
    Effect.gen(function* () {
      const { id } = artifactOfToolResult((yield* tool("artifact_publish", { title: "a", html: "one" })).text)!;
      yield* tool("artifact_publish", { artifact: id, html: "two" });
      expect((yield* tool("artifact_rename", { artifact: id, title: " New  name " })).isError).toBe(false);
      const restored = yield* tool("artifact_restore", { artifact: id, version: "1" });
      expect(artifactOfToolResult(restored.text)).toEqual({ id, version: 3 });
      expect(readFileSync(at(id, "v3", "index.html"), "utf8")).toBe("one");
      const detail = yield* artifacts.get(id);
      expect(detail.artifact.title).toBe("New name");
      expect(detail.versions.map((v) => v.note)).toEqual(["Restored version 1", "", ""]);
      expect(yield* tool("artifact_restore", { artifact: id, version: 9 })).toEqual({ text: ARTIFACT_COPY.noVersion, isError: true });

      const other = yield* Projects.insertOrGet({ name: "q", path: join(project, "q") });
      for (const [name, input] of [["artifact_rename", { title: "x" }], ["artifact_restore", { version: 1 }], ["artifact_delete", {}]] as const) {
        expect((yield* tool(name, { artifact: id, ...input }, other.id)).isError, name).toBe(true);
      }
      expect((yield* artifacts.get(id)).artifact).toMatchObject({ title: "New name", version: 3 });

      expect((yield* tool("artifact_delete", { artifact: id })).isError).toBe(false);
      expect(yield* artifacts.list(projectId)).toEqual([]);
      expect(existsSync(at(id))).toBe(false);
    }),
  ));

test("a design is drawn screen by screen; one turn's changes are one version, the next turn's the next", () =>
  run(({ artifacts, tool }) =>
    Effect.gen(function* () {
      const made = yield* tool("design_create", { title: "Checkout", screens: "Cart\n\n Payment \nDone" });
      const { id, version } = artifactOfToolResult(made.text)!;
      expect(version).toBe(1);
      expect(made.text).toContain("Not drawn yet: Cart, Payment, Done.");
      expect((yield* artifacts.canvas(id, 1)).screens.map((s) => [s.id, s.x, s.y, s.width, s.height, s.rev, s.url])).toEqual([
        ["cart", 0, 0, 390, 844, null, null],
        ["payment", 470, 0, 390, 844, null, null],
        ["done", 940, 0, 390, 844, null, null],
      ]);

      const drawn = yield* tool("design_screen", { design: id, screen: "cart", html: "<h1>Your cart</h1>" });
      expect(drawn.isError).toBe(false);
      expect(artifactOfToolResult(drawn.text), "the turn's version is already on show").toBeNull();
      expect(drawn.text).toContain(`[artifact-changed:${id}]`);
      expect(yield* artifacts.get(id)).toMatchObject({ artifact: { kind: "design", version: 1 }, screens: { total: 3, drawn: 1 } });
      expect((yield* artifacts.canvas(id, 1)).screens[0]!.url).toBe("/frame/x/cart.html");

      const edit = { design: id, screen: "Cart", old_text: "Your cart", new_text: "Cart" };
      const next = yield* tool("design_edit", { ...edit, note: "Shorter title" }, undefined, "turn-2");
      expect(artifactOfToolResult(next.text)).toEqual({ id, version: 2 });
      yield* tool("design_remove_screen", { design: id, screen: "done" }, undefined, "turn-2");
      const detail = yield* artifacts.get(id);
      expect(detail.versions.map((v) => [v.version, v.note])).toEqual([[2, "Shorter title"], [1, ""]]);
      expect(detail.screens).toEqual({ total: 2, drawn: 1 });
      expect([1, 2].map((v) => readFileSync(at(id, `v${v}`, "cart.html"), "utf8"))).toEqual(["<h1>Your cart</h1>", "<h1>Cart</h1>"]);
      expect((yield* artifacts.canvas(id, 1)).screens.map((s) => s.name)).toEqual(["Cart", "Payment", "Done"]);

      // Brought back, it is a version of its own: the same turn's next change does not draw into it.
      yield* tool("artifact_restore", { artifact: id, version: 1 }, undefined, "turn-2");
      expect(artifactOfToolResult((yield* tool("design_screen", { design: id, screen: "Help", html: "x" }, undefined, "turn-2")).text)?.version).toBe(4);
      expect((yield* artifacts.canvas(id, 4)).screens.at(-1)).toMatchObject({ id: "help", x: 1410 });
      expect((yield* tool("artifact_read", { artifact: id })).text).toContain('"name": "Payment"');
    }),
  ));

test("a design refuses what it cannot draw, and nothing changes", () =>
  run(({ artifacts, tool }) =>
    Effect.gen(function* () {
      const { id } = artifactOfToolResult((yield* tool("design_create", { title: "a", screens: '["Çay & kahve","Çay kahve","../x"]' })).text)!;
      expect((yield* artifacts.canvas(id, 1)).screens.map((s) => s.id)).toEqual(["cay-kahve", "cay-kahve-2", "x"]);
      yield* tool("design_screen", { design: id, screen: "x", html: "<p>a</p><p>a</p>" });
      const before = (yield* artifacts.get(id)).artifact;
      const page = artifactOfToolResult((yield* tool("artifact_publish", { title: "p", html: "x" })).text)!.id;
      const refusals: [string, Record<string, unknown>, string][] = [
        ["design_edit", { screen: "x", old_text: "<p>a</p>", new_text: "b" }, DESIGN_COPY.manyMatches(2)],
        ["design_edit", { screen: "x", old_text: "zzz", new_text: "b" }, DESIGN_COPY.noMatch],
        ["design_edit", { screen: "cay-kahve", old_text: "a", new_text: "b" }, DESIGN_COPY.notDrawn("Çay & kahve")],
        ["design_screen", { screen: "x", width: "9000" }, DESIGN_COPY.size],
        ["design_screen", { screen: "x", x: "left" }, DESIGN_COPY.place],
        ["design_screen", { design: page, screen: "x", html: "x" }, ARTIFACT_COPY.otherKind("page", "design")],
        ["design_screen", { design: "nope", screen: "x", html: "x" }, ARTIFACT_COPY.notFound],
        ["artifact_publish", { artifact: id, html: "x" }, ARTIFACT_COPY.notPage("design")],
        ["design_create", { title: "b", screens: " " }, DESIGN_COPY.noScreens],
      ];
      for (const [name, input, message] of refusals) expect(yield* tool(name, { design: id, ...input }), name).toEqual({ text: message, isError: true });
      expect((yield* tool("design_remove_screen", { design: id, screen: "nope" })).isError).toBe(true);
      expect((yield* artifacts.get(id)).artifact).toEqual(before);
      expect(yield* Effect.flip(artifacts.grant(id, 1))).toMatchObject({ reason: "not-found" });
      expect(yield* Effect.flip(artifacts.canvas(page, 1))).toMatchObject({ reason: "not-found" });
    }),
  ));

test("pages, tweaks and links: agents declare them, the owner sets them, and each side's changes are a version of their own", () =>
  run(({ artifacts, tool }) =>
    Effect.gen(function* () {
      const { id } = artifactOfToolResult((yield* tool("design_create", { title: "Shop", screens: "Cart\nPayment" })).text)!;
      yield* tool("design_screen", { design: id, screen: "Cart", html: '<a href="payment.html">Pay</a><i data-go="nowhere"></i><h1> Your\n cart </h1>' });
      expect((yield* tool("design_screen", { design: id, screen: "Payment", html: "<p>Pay</p>" })).text).toContain("Links that lead to no screen: Cart → nowhere.");
      expect((yield* tool("design_page", { design: id, name: "Desktop", screens: "Wide cart", width: 1280, height: 800 })).isError).toBe(false);
      expect((yield* tool("design_tweak", { design: id, tweak: "accent", kind: "color", value: "#1F5C44", options: "#1f5c44\nred\n#aa0000" })).isError).toBe(false);
      expect((yield* tool("design_tweak", { design: id, tweak: "radius", kind: "number", value: 12, min: 0, max: 24, unit: "px" })).isError).toBe(false);
      const made = yield* artifacts.canvas(id, 1);
      expect(made.pages).toEqual([{ id: "page-1", name: "Page 1" }, { id: "desktop", name: "Desktop" }]);
      expect(made.screens.map((s) => [s.id, s.page, s.x, s.width])).toEqual([["cart", undefined, 0, 390], ["payment", undefined, 470, 390], ["wide-cart", "desktop", 0, 1280]]);
      expect(made.tweaks).toEqual([
        { id: "accent", label: "Accent", kind: "color", options: ["#1f5c44", "#aa0000"], value: "#1f5c44", initial: "#1f5c44" },
        { id: "radius", label: "Radius", kind: "number", min: 0, max: 24, unit: "px", value: "12", initial: "12" },
      ]);
      for (const [name, input, message] of [
        ["design_tweak", { tweak: "a b", kind: "color" }, DESIGN_COPY.tweakId],
        ["design_tweak", { tweak: "x", kind: "color", value: "red;}" }, DESIGN_COPY.tweakValue({ id: "x", kind: "color" })],
        ["design_tweak", { tweak: "x", kind: "choice", options: 'a"\nb' }, DESIGN_COPY.tweakOptions],
        ["design_page", { page: "page-9", remove: true }, "There is no page \"page-9\". The pages: Page 1, Desktop."],
      ] as const) expect(yield* tool(name, { design: id, ...input }), message).toEqual({ text: message, isError: true });

      // The owner's: a version of their own, then in place; the turn at work goes on in it.
      const set = (value: string) => artifacts.editDesign(id, [{ do: "set-tweak", tweak: "accent", value }]);
      expect((yield* set("#000000")).version).toBe(2);
      expect((yield* artifacts.editDesign(id, [{ do: "words", screen: "cart", from: "Your cart", to: "A < B" }, { do: "screen", screen: "payment", hidden: true }, { do: "duplicate", screen: "cart" }])).version).toBe(3);
      expect(readFileSync(at(id, "v3", "cart-copy.html"), "utf8")).toContain("<h1> A &lt; B </h1>");
      expect((yield* tool("design_edit", { design: id, screen: "payment", old_text: "Pay", new_text: "Paid" })).text).toContain("version 3");
      expect((yield* tool("design_edit", { design: id, screen: "payment", old_text: "Paid", new_text: "P" }, undefined, "turn-2")).text).toContain("version 4");
      expect((yield* set("#111111")).version).toBe(5);
      expect(yield* Effect.flip(set("url(x)"))).toMatchObject({ reason: "refused" });
      expect(yield* Effect.flip(artifacts.editDesign(id, [{ do: "remove", screen: "cart" }, { do: "remove", screen: "gone" }]))).toMatchObject({ reason: "refused" });
      expect((yield* artifacts.canvas(id, 1)).tweaks[0]!.value).toBe("#1f5c44");

      // A share has what the canvas shows: no hidden screen, and the values as they are set.
      const pack = yield* artifacts.pack(id);
      expect(pack.screens.map((s) => s.name)).toEqual(["Cart", "Cart copy"]);
      expect(Buffer.from(pack.files[0]!.bytes).toString()).toContain(":root{--accent:#111111;--radius:12px}");

      yield* artifacts.editDesign(id, [{ do: "remove-page", page: "page-1" }]);
      expect((yield* artifacts.canvas(id, 5)).pages, "what was removed stays in the version before").toHaveLength(2);
      const left = yield* artifacts.canvas(id, 6);
      expect([left.pages.length, left.screens.map((s) => s.id)]).toEqual([1, ["wide-cart"]]);
      expect(existsSync(at(id, "v6", "cart.html"))).toBe(false);
    }),
  ));

test("a hand on a design: styles, locks, groups, words everywhere, guides, and a design system's values", () =>
  run(({ artifacts, tool }) =>
    Effect.gen(function* () {
      const { id } = artifactOfToolResult((yield* tool("design_create", { title: "Shop", screens: "Cart\nPayment\nDone" })).text)!;
      yield* tool("design_screen", { design: id, screen: "Cart", html: "<main><h1>Acme cart</h1><p>a</p><p>b</p></main>" });
      yield* tool("design_screen", { design: id, screen: "Payment", html: "<h1>Pay Acme</h1><script>'Acme'</script>" });
      const file = (screen: string, version = 1) => readFileSync(at(id, `v${version}`, `${screen}.html`), "utf8");
      const good = (name: string, input: Record<string, unknown>) =>
        tool(name, { design: id, ...input }).pipe(Effect.tap((r) => Effect.sync(() => expect(r.isError, `${name} ${JSON.stringify(input)}: ${r.text}`).toBe(false))));

      yield* good("design_style", { screen: "cart", selector: "main > h1\nmain > p:nth-of-type(1)", styles: "font-size: 20px; color: var(--primary)" });
      yield* good("design_style", { screen: "cart", selector: "main > h1", unset: "color" });
      yield* good("design_style", { screen: "cart", selector: "main > p:nth-of-type(2)", do: "duplicate" });
      expect(file("cart")).toBe('<main><h1 style="font-size: 20px">Acme cart</h1><p style="font-size: 20px; color: var(--primary)">a</p><p>b</p><p>b</p></main>');
      yield* good("design_style", { screen: "cart", selector: "main > p:nth-of-type(2)\nmain > p:nth-of-type(3)", do: "remove" });
      expect(file("cart")).not.toContain("<p>b</p>");

      // Words, where they are read.
      expect((yield* good("design_find", { text: "acme" })).text).toBe("Cart (cart): 1: … Acme cart …\nPayment (payment): 1: … Pay Acme …");
      yield* good("design_arrange", { screens: "Payment", do: "lock" });
      yield* good("design_find", { text: "acme", replace: "Nova" });
      expect([file("cart").includes("Nova cart"), file("payment")]).toEqual([true, "<h1>Pay Acme</h1><script>'Acme'</script>"]);
      for (const [name, input] of [
        ["design_screen", { screen: "payment", html: "x" }],
        ["design_edit", { screen: "payment", old_text: "Pay", new_text: "x" }],
        ["design_remove_screen", { screen: "payment" }],
        ["design_style", { screen: "payment", selector: "h1", styles: "color: red" }],
      ] as const) expect((yield* tool(name, { design: id, ...input })).text, name).toBe(DESIGN_COPY.locked(["Payment"]));

      // Side by side round what is locked; together in a group.
      yield* good("design_screen", { screen: "cart", x: 900, y: 0 });
      yield* good("design_page", { page: "page-1", arrange: "true" });
      expect((yield* artifacts.canvas(id, 1)).screens.map((s) => [s.id, s.x, s.locked])).toEqual([["cart", 0, undefined], ["payment", 470, true], ["done", 940, undefined]]);
      yield* good("design_arrange", { screens: "Payment", do: "unlock" });
      yield* good("design_arrange", { screens: "Cart\nDone", do: "group" });
      yield* good("design_screen", { screen: "Done", y: 300 });
      yield* good("design_arrange", { screens: "Cart\nDone", do: "align-bottom" });
      expect((yield* artifacts.canvas(id, 1)).screens.map((s) => [s.group, s.y])).toEqual([["Group 1", 300], [undefined, 0], ["Group 1", 300]]);
      yield* good("design_arrange", { screens: "Cart\nDone", do: "ungroup" });

      yield* good("design_guides", { x: "16\n374", y: 100, columns: 4, margin: 20 });
      yield* good("design_guides", { x: "none" });
      const laid = yield* artifacts.canvas(id, 1);
      expect([laid.guides, laid.grid]).toEqual([[{ id: "guide-3", page: "page-1", axis: "y", at: 100 }], { columns: 4, margin: 20, gutter: 16 }]);

      const system = artifactOfToolResult((yield* tool("system_create", { title: "Nova", values: "primary: #1f5c44\n--radius-card = 12px", components: [{ name: "Button", html: "<button>Go</button>", note: "One a screen" }], rules: "Calm." })).text)!.id;
      expect((yield* tool("system_read", { system })).text).toContain("--radius-card: 12px (radius)");
      expect((yield* tool("system_read", { system, component: "button" })).text).toContain("<button>Go</button>");
      yield* good("design_use_system", { system });
      expect((yield* tool("system_set", { system, values: [{ id: "primary", value: "#000000", note: "Ink" }] })).isError).toBe(false);
      expect((yield* artifacts.canvas(id, 1)).system).toEqual({ id: system, version: 1, title: "Nova", tokens: [{ id: "primary", value: "#1f5c44" }, { id: "radius-card", value: "12px" }] });
      yield* good("design_use_system", { system });
      expect(Buffer.from((yield* artifacts.pack(id)).files[0]!.bytes).toString()).toContain(":root{--primary:#000000;--radius-card:12px}");
      expect((yield* tool("system_remove", { system, ids: "button" })).isError).toBe(false);

      for (const [name, input, message] of [
        ["design_style", { screen: "cart", selector: "main > h2", styles: "color: red" }, DESIGN_COPY.noElement("main > h2")],
        ["design_style", { screen: "cart", selector: "main > h1", styles: "color: </style>" }, DESIGN_COPY.style],
        ["design_style", { screen: "cart", selector: "main > h1" }, DESIGN_COPY.style],
        ["design_find", { text: "nobody", replace: "x" }, DESIGN_COPY.notFound("nobody")],
        ["design_guides", { x: "left" }, DESIGN_COPY.guide],
        ["design_guides", { columns: 99 }, DESIGN_COPY.grid],
        ["design_use_system", { system: id }, ARTIFACT_COPY.noSystem],
        ["system_set", { system, values: "x: a}b" }, '"a}b" is not a value for x: one line of CSS, without ; { } < > or \\.'],
        ["system_set", { system, values: "nonsense" }, '"nonsense" is not a value. Write one per line, such as primary: #1f5c44.'],
      ] as const) expect(yield* tool(name, { design: id, ...input }), message).toEqual({ text: message, isError: true });
      expect((yield* tool("design_use_system", { design: id, system }, "other-project")).isError).toBe(true);

      // The owner's: what cannot be set back by an edit is a version of its own.
      const v = (yield* artifacts.editDesign(id, [{ do: "style", screen: "cart", selectors: ["main > h1"], set: { color: "red" } }])).version;
      expect((yield* artifacts.editDesign(id, [{ do: "words", screen: "cart", from: "Nova cart", to: "Bag", selector: "main > h1" }])).version).toBe(v);
      expect((yield* artifacts.editDesign(id, [{ do: "replace", from: "Bag", to: "Basket" }])).version).toBe(v + 1);
      expect((yield* artifacts.editDesign(id, [{ do: "system", system: null }])).version).toBe(v + 2);
      expect((yield* artifacts.canvas(id, v + 2)).system).toBeUndefined();
      expect(file("cart", v)).toContain(">Bag<");
    }),
  ));

test("a design is taken out as pictures, pages and a zip, and an agent looks at it", () =>
  run(({ artifacts, tool, drawn, granted, live }) =>
    Effect.gen(function* () {
      const { id } = artifactOfToolResult((yield* tool("design_create", { title: "Shop: one", screens: "Cart\nPay/ment\nDone" })).text)!;
      expect(yield* Effect.flip(artifacts.exportAs(null, { artifactId: id, as: "png" }))).toMatchObject({ message: ARTIFACT_COPY.nothingDrawn });
      yield* tool("design_tweak", { design: id, tweak: "accent", kind: "color", value: "#112233" });
      yield* tool("design_screen", { design: id, screen: "Cart", html: "<main><b data-go=\"payment\">Go</b></main>" });
      const one = yield* artifacts.exportAs(null, { artifactId: id, as: "png" });
      expect([one.name, one.type, drawn[0]]).toEqual(["Cart.png", "image/png", { as: "png", width: 390, height: 844, selector: null, scale: 2 }]);
      expect(Buffer.from(one.bytes).toString()).toContain("--accent:#112233");
      expect(existsSync(granted.at(-1)!.dir)).toBe(false);
      yield* tool("design_screen", { design: id, screen: "pay-ment", html: "<p>Pay</p>" });
      const both = yield* artifacts.exportAs(null, { artifactId: id, as: "svg" });
      expect([both.name, Object.keys(unzipOf(both.bytes))]).toEqual(["Shop one.zip", ["Cart.svg", "Pay ment.svg"]]);
      const clear = yield* artifacts.exportAs(null, { artifactId: id, as: "png", screens: ["cart"], scale: 3, clear: true });
      expect(drawn.at(-1)).toMatchObject({ scale: 3, clear: true });
      expect(Buffer.from(clear.bytes).toString()).toContain("background:transparent!important");
      const zip = unzipOf((yield* artifacts.exportAs(null, { artifactId: id, as: "zip" })).bytes);
      expect(Object.keys(zip)).toEqual(["cart.html", "pay-ment.html", "index.html"]);
      expect(Buffer.from(zip["cart.html"]!).toString()).toContain("data-go");
      expect(Buffer.from((yield* artifacts.exportAs(null, { artifactId: id, as: "html", screens: ["cart"], selector: "main > b" })).bytes).toString()).toBe('<b data-go="payment">Go</b>');

      const look = yield* tool("design_look", { design: id, screen: "Cart", selector: "main > b" });
      expect([look.isError, drawn.at(-1)]).toEqual([false, { as: "png", width: 390, height: 844, selector: "main > b", scale: 1 }]);
      expect(Buffer.from(look.image!.data, "base64").toString()).toContain("png of");
      expect((yield* tool("design_export", { design: id, screens: "Cart", as: "svg", as_text: "true" })).text).toContain("svg of");
      expect((yield* tool("design_people", { design: id })).text).toBe(ARTIFACT_TOOL_COPY.nobody);
      yield* Effect.forkChild(Stream.runDrain(live.watch(id, 7, { accountId: "bob", name: "Bob", isOwner: false })));
      yield* Effect.sleep(20);
      yield* live.point(id, 7, null, ["cart"]);
      expect((yield* tool("design_people", { design: id })).text).toBe("Bob, has taken Cart");
      const page = artifactOfToolResult((yield* tool("artifact_publish", { title: "Page", html: "<p>x</p>" })).text)!.id;
      expect((yield* tool("design_look", { design: page })).isError).toBe(false);
      expect(drawn.at(-1)).toMatchObject({ width: 1280, height: null });
      for (const [input, message] of [
        [{ screen: "Nope" }, 'There is no screen "Nope". The screens: Cart, Pay/ment, Done.'],
        [{ screen: "Done" }, DESIGN_COPY.notDrawn("Done")],
        [{ selector: "main" }, ARTIFACT_COPY.oneScreen],
        [{ screen: "Cart", selector: "#nope" }, ARTIFACT_COPY.notDrawn],
        [{ screen: "Cart", selector: "a{" }, DESIGN_COPY.noElement("a{")],
      ] as const) expect((yield* tool("design_look", { design: id, ...input })).text).toBe(message);
      expect((yield* tool("design_look", { design: id, screen: "Cart" }, "other-project")).text).toBe(ARTIFACT_COPY.notFound);
    }),
  ));

test("a spreadsheet: made from rows, written, formatted, sorted and filled by an agent, edited by the owner", () =>
  run(({ artifacts, tool }) =>
    Effect.gen(function* () {
      const made = yield* tool("sheet_create", { title: "Costs", rows: "Item,Qty,Price\nPack,2,44.5\nBottle,3,32", header: "true" });
      const { id, version } = artifactOfToolResult(made.text)!;
      expect([version, made.isError]).toEqual([1, false]);
      const book = Effect.suspend(() => artifacts.docText(id, "sheet")).pipe(Effect.map((d) => parseWorkbook(d.text)));

      const wrote = yield* tool("sheet_write", { sheet: id, cells: '{"D1":"Total","D2":"=B2*C2","E2":"=NOPE(1)"}' });
      expect(wrote.text).toContain("Cells with errors: E2 #NAME?.");
      yield* tool("sheet_write", { sheet: id, cells: { E2: "" } });
      yield* tool("sheet_fill", { sheet: id, from: "D2", to: "D2:D3" });
      yield* tool("sheet_format", { sheet: id, range: "C:D", kind: "currency", symbol: "€", widths: { A: 200 } });
      yield* tool("sheet_sort", { sheet: id, by: "A" });
      yield* tool("sheet_rows", { sheet: id, action: "insert", at: "4", count: 1 });
      yield* tool("sheet_tabs", { sheet: id, action: "add", tab: "Sum", rows: [["All", "='Sheet 1'!D2+'Sheet 1'!D3"]] });
      expect((yield* tool("sheet_read", { sheet: id })).text).toContain("Tabs: Sheet 1 (A1:D3, 1 rows frozen), Sum (A1:B1).");
      expect((yield* tool("sheet_read", { sheet: id })).text).toContain("\tA\tB\tC\tD\n1\tItem\tQty\tPrice\tTotal\n2\tBottle\t3\t€32.00\t€96.00\n3\tPack\t2\t€44.50\t€89.00");
      expect((yield* tool("sheet_read", { sheet: id, range: "D2:D3", show: "formulas" })).text).toContain("2\t=B2*C2\n3\t=B3*C3");
      expect((yield* tool("sheet_read", { sheet: id, tab: "sum" })).text).toContain("1\tAll\t185");
      expect((yield* artifacts.get(id)).versions).toHaveLength(1);

      yield* artifacts.editDoc(id, "sheet", sheetChange(() => [{ do: "cells", tab: "sheet-1", cells: { B2: { v: "10" } } }]));
      expect((yield* artifacts.get(id)).versions[0]).toMatchObject({ version: 2, note: "Your changes" });
      expect((yield* book).tabs[0]!.widths).toEqual({ A: 200 });
      expect(Buffer.from((yield* artifacts.pack(id)).files[0]!.bytes).toString()).toContain("€320.00");

      for (const [name, input, says] of [
        ["sheet_write", { cells: "{" }, "not valid JSON"],
        ["sheet_write", { cells: { nowhere: 1 } }, "is not a cell"],
        ["sheet_write", {}, "Give rows or cells"],
        ["sheet_write", { tab: "None", cells: { A1: 1 } }, 'no tab "None"'],
        ["sheet_format", { range: "A1", fill: "teal" }, "fill must be one of"],
        ["sheet_sort", { by: "Z" }, "columns of the range"],
        ["sheet_tabs", { action: "add", path: "../secret.csv" }, "outside this chat's folder"],
      ] as const) {
        const r = yield* tool(name, { sheet: id, ...input });
        expect([r.isError, r.text.includes(says)], `${name}: ${r.text}`).toEqual([true, true]);
      }
    }),
  ));

test("a spreadsheet from a file of the project: every tab, by its path inside the chat's folder only", () =>
  run(({ artifacts, tool }) =>
    Effect.gen(function* () {
      writeFileSync(join(project, "plan.xlsx"), writeXlsx({ tabs: [{ id: "a", name: "Plan", cells: { A1: { v: "1" }, A2: { v: "=A1+1" } } }, { id: "b", name: "Notes", cells: {} }] }));
      writeFileSync(join(project, "more.csv"), "x,1\n");
      writeFileSync(join(project, "page.txt"), "x");
      symlinkSync("/etc/hosts", join(project, "link.csv"));
      const made = yield* tool("sheet_create", { title: "Plan", path: "plan.xlsx" });
      expect(made.text).toContain("Took in plan.xlsx: Plan (2 rows), Notes (0 rows).");
      const { id } = artifactOfToolResult(made.text)!;
      yield* tool("sheet_tabs", { sheet: id, action: "add", path: join(project, "more.csv") });
      expect(parseWorkbook((yield* artifacts.docText(id, "sheet")).text).tabs.map((t) => t.name)).toEqual(["Plan", "Notes", "more"]);
      for (const path of ["page.txt", "link.csv", "gone.csv", "/etc/hosts.csv"]) expect((yield* tool("sheet_create", { title: "x", path })).isError, path).toBe(true);
    }),
  ));

test("a PDF of the project: opened, read, searched, highlighted, filled and taken apart, by the owner too", () =>
  run(({ artifacts, tool }) =>
    Effect.gen(function* () {
      const file = samplePdf([["Lease of the flat", "The rent is due monthly."], ["Notice is thirty days."], ["Annex"]], true);
      writeFileSync(join(project, "lease.pdf"), file);
      writeFileSync(join(project, "fake.pdf"), "not one");
      const made = yield* tool("pdf_open", { path: "lease.pdf" });
      const { id, version } = artifactOfToolResult(made.text)!;
      expect([version, made.text]).toEqual([1, expect.stringContaining('PDF "lease"')]);
      expect(made.text).toContain("3 pages, 595 × 842 pt.");
      expect(made.text).toContain('  term (choice, page 1: 1 year | 2 years) = "1 year"');
      expect((yield* tool("pdf_open", { path: "fake.pdf" })).text).toContain("not a PDF");
      expect((yield* tool("pdf_open", { path: "/etc/hosts.pdf" })).isError).toBe(true);
      expect((yield* tool("artifact_read", { artifact: id })).text).toContain("pdf_read");
      expect(yield* artifacts.list()).toHaveLength(1);

      const read = yield* tool("pdf_read", { pdf: id, pages: "2-" });
      expect(read.text).toContain("--- page 2 ---\nNotice is thirty days.\n\n--- page 3 ---\nAnnex");
      expect((yield* tool("pdf_read", { pdf: id, pages: "4" })).text).toBe("pages must be like 1-3, 7, within 1 to 3.");
      expect((yield* tool("pdf_search", { pdf: id, text: "THIRTY  days" })).text).toContain("once.\npage 2:");

      const marked = yield* tool("pdf_highlight", { pdf: id, passages: '[{"text":"thirty days","note":"Usual: 90","color":"pink"},{"text":"rent","page":1}]' });
      expect(marked.text).toContain("Highlighted 2 places.");
      expect((yield* tool("pdf_highlight", { pdf: id, passages: [{ text: "ninety days" }] })).text).toContain('"ninety days" is not in this PDF.');
      yield* tool("pdf_fill", { pdf: id, fields: { Tenant: "Ada Park", agree: true, term: "2 years" } });
      expect((yield* tool("pdf_fill", { pdf: id, fields: { term: "9 years" } })).text).toContain("takes one of: 1 year, 2 years");
      const after = (yield* tool("pdf_read", { pdf: id })).text;
      expect(after).toContain('page 2: "thirty days." (note: Usual: 90)');
      expect(after).toContain('tenant (text, page 1) = "Ada Park"');
      expect(after).toContain('agree (checkbox, page 1) = "on"');
      expect((yield* artifacts.get(id)).versions).toHaveLength(1);

      // The owner's highlight is a version of its own; the agent takes its own away in it.
      yield* artifacts.editPdf(id, async (now) => (await pdfWork("edit", now!, { edits: [{ do: "mark", page: 3, rects: [[72, 750, 110, 775]], color: "blue", note: "" }] })).file);
      expect((yield* artifacts.get(id)).versions[0]).toMatchObject({ version: 2, note: "Your changes" });
      const mark = /(\d+R), page 2:/.exec((yield* tool("pdf_read", { pdf: id })).text)![1]!;
      expect((yield* tool("pdf_highlight", { pdf: id, remove: [{ id: mark, page: 2 }] })).text).toContain("Removed 1. PDF");
      expect((yield* tool("pdf_read", { pdf: id })).text).toMatch(/Highlights:\n {2}\d+R, page 1: "rent"\n {2}\d+R, page 3: "Annex"\n\n/);

      writeFileSync(join(project, "annex.pdf"), samplePdf([["Annex A"], ["Annex B"]]));
      expect((yield* tool("pdf_pages", { pdf: id, parts: '[{"pages":"2,1"},{"path":"annex.pdf"},{"pages":"2"}]' })).text).toContain("It has 5 pages now.");
      expect((yield* tool("pdf_read", { pdf: id, pages: "1-" })).text).toMatch(/page 1 ---\nNotice[^-]*--- page 2 ---\nLease[^-]*--- page 3 ---\nAnnex A[^-]*--- page 4 ---\nAnnex B[^-]*--- page 5 ---\nNotice/);
      const part = yield* tool("pdf_pages", { pdf: id, parts: '[{"pages":"3-4"}]', title: "Annexes" });
      expect(artifactOfToolResult(part.text)!.id).not.toBe(id);

      expect(panelEffectOf("mcp__aftermath-artifacts__pdf_show", (yield* tool("pdf_show", { pdf: id, text: "annex b" })).text, false)).toEqual({
        type: "panel",
        command: { do: "open", tab: "artifacts", item: id, line: 4, find: "annex b" },
      });
      expect((yield* tool("artifact_share", { artifact: id })).isError).toBe(true);
      expect((yield* tool("pdf_read", { pdf: id }, "another project")).text).toBe("There is no PDF with that id in this project. artifact_list lists them.");
      // The project's own file is as it was.
      expect(readFileSync(join(project, "lease.pdf")).equals(Buffer.from(file))).toBe(true);
    }),
  ));

test("a PDF made of a page: from html, from a design with a page a screen, and refused when it did not print", () =>
  run(({ artifacts, printed, granted, tool }) =>
    Effect.gen(function* () {
      const made = yield* tool("pdf_create", { title: "Invoice", html: "<p>Invoice 7</p>", paper: "letter", page_numbers: "true" });
      expect(made.text).toContain("Made it.");
      expect(printed[0]!.paper).toMatchObject({ width: 8.5, height: 11, numbers: true, own: true });
      expect(existsSync(granted[0]!.dir)).toBe(false);
      const { id } = artifactOfToolResult(made.text)!;
      expect(artifactOfToolResult((yield* tool("pdf_create", { pdf: id, html: "<p>Invoice 8</p>" })).text)).toEqual({ id, version: 2 });
      expect((yield* tool("pdf_read", { pdf: id })).text).toContain("Invoice 8");
      expect((yield* tool("pdf_create", { title: "x", html: "<p>blank</p>" })).text).toBe(ARTIFACT_COPY.notPrinted);
      expect((yield* tool("pdf_create", { title: "x", artifact: id })).text).toBe(ARTIFACT_COPY.printsItself);
      expect((yield* tool("pdf_create", { title: "x", html: "a", path: "b" })).isError).toBe(true);

      const design = artifactOfToolResult((yield* tool("design_create", { title: "Shop", screens: "Cart\nPayment", width: 480, height: 960 })).text)!.id;
      yield* tool("design_screen", { design, screen: "Cart", html: "<html><body>Cart</body></html>" });
      yield* tool("design_screen", { design, screen: "Payment", html: "<html><body>Payment</body></html>" });
      const both = yield* artifacts.print(null, { artifactId: design }, PRINT_A4);
      expect(printed.at(-1)!.paper).toMatchObject({ width: 5, height: 10, margin: 0 });
      expect((yield* Effect.promise(() => pdfWork("text", both, { pages: "1-", max: 1_000 }))).pages.map((p) => p.text)).toEqual([expect.stringContaining("Cart"), expect.stringContaining("Payment")]);
      const one = yield* artifacts.print(null, { artifactId: design, screens: ["payment"] }, PRINT_A4);
      expect((yield* Effect.promise(() => pdfWork("text", one, { pages: "1-", max: 1_000 }))).pages.map((p) => p.text)).toEqual([expect.stringContaining("Payment")]);
      expect(yield* Effect.flip(artifacts.print(null, { artifactId: design, screens: ["gone"] }, PRINT_A4))).toMatchObject({ message: ARTIFACT_COPY.nothingDrawn });
    }),
  ));

test("a whiteboard: drawn from text, changed item by item, by the owner too, and shared as a page", () =>
  run(({ artifacts, tool }) =>
    Effect.gen(function* () {
      const made = yield* tool("whiteboard_create", { title: "Checkout flow", diagram: "Cart -> Payment: pays\nPayment -> Done {ellipse, green}" });
      const { id, version } = artifactOfToolResult(made.text)!;
      expect([version, made.isError]).toEqual([1, false]);
      const read = yield* tool("whiteboard_read", { whiteboard: id });
      expect(read.text).toContain('arrow: arrow "pays" from cart to payment');
      expect(read.text).toMatch(/done: ellipse "Done" at \d+,\d+, 160x100, green/);

      // The same turn goes on in version 1; what is left out stays; a new item finds its own place.
      expect((yield* tool("whiteboard_put", { whiteboard: id, items: '[{"id":"cart","color":"blue"},{"type":"note","text":"Ask Ada"}]' })).text).toContain("[artifact-changed:");
      const board = parseWhiteboard((yield* artifacts.docText(id, "whiteboard")).text);
      expect(board.items.find((i) => i.id === "cart")).toMatchObject({ text: "Cart", color: "blue", type: "box" });
      expect(board.items.find((i) => i.id === "note")!.y).toBeGreaterThan(100);

      // The owner's change is a version of its own, and the turn goes on in it.
      yield* artifacts.editDoc(id, "whiteboard", whiteboardChange(() => [{ do: "remove", ids: ["payment"] }]));
      yield* tool("whiteboard_order", { whiteboard: id, ids: "note", to: "back" });
      expect((yield* artifacts.get(id)).versions.map((v) => [v.version, v.note])).toEqual([[2, "Your changes"], [1, ""]]);
      expect(parseWhiteboard((yield* artifacts.docText(id, "whiteboard")).text).items[0]!.id).toBe("note");
      expect(parseWhiteboard((yield* artifacts.docText(id, "whiteboard", 1)).text).items.some((i) => i.id === "payment")).toBe(true);

      const pack = yield* artifacts.pack(id);
      expect(pack.files.map((f) => f.path)).toEqual(["index.html"]);
      expect(Buffer.from(pack.files[0]!.bytes).toString()).toContain("Ask Ada");

      for (const [name, input, says] of [
        ["whiteboard_put", { items: "note" }, "JSON list"],
        ["whiteboard_put", { items: [{ type: "blob" }] }, "is not a type"],
        ["whiteboard_put", { items: [{ type: "arrow", from: "nobody" }] }, 'no item "nobody"'],
        ["whiteboard_remove", { ids: "nobody" }, "Not on the board"],
        ["design_screen", { design: id, screen: "a", html: "x" }, "is a whiteboard, not a design"],
      ] as const) {
        const r = yield* tool(name, { whiteboard: id, ...input });
        expect([r.isError, r.text.includes(says)], `${name}: ${r.text}`).toEqual([true, true]);
      }
      expect((yield* tool("whiteboard_put", { whiteboard: id, items: "[{}]" }, "other-project")).isError).toBe(true);
      expect((yield* artifacts.get(id)).artifact.version).toBe(2);
    }),
  ));

const designWithCart = (tool: Env["tool"]) =>
  Effect.gen(function* () {
    const { id } = artifactOfToolResult((yield* tool("design_create", { title: "Checkout", screens: "Cart" })).text)!;
    yield* tool("design_screen", { design: id, screen: "Cart", html: "<h1>Cart</h1>" });
    return id;
  });
/** A turn as the chat stores it: the owner's message, who ran it and what it said. */
const turnRows = (sql: SqlClient.SqlClient, turnId: string, text: string, reply: string) =>
  Effect.forEach(
    [
      { type: "user-message", text },
      { type: "turn-started", agent: "claude", model: "m", permissionMode: "ask" },
      { type: "text-delta", partId: "p", text: reply },
    ],
    (body, i) => sql`INSERT INTO messages (thread_id, turn_id, seq, type, body, at) VALUES ('t1', ${turnId}, ${Number(turnId.slice(1)) * 10 + i}, ${body.type}, ${JSON.stringify(body)}, '2026-01-01')`,
  );

test("a comment stands on a page's empty canvas too, by the screen it is nearest to", () =>
  run(({ comments, chat, tool }) =>
    Effect.gen(function* () {
      const id = yield* designWithCart(tool);
      const first = yield* comments.add({ id, screenId: "page:page-1", x: 500.4, y: -20, target: { label: "x", kind: "text", selector: "p" }, text: "A receipt here" });
      expect(designNoteOf(chat.calls[0]!)).toEqual({ artifactId: id, screenId: "page:page-1", commentId: first, selector: "500 -20", label: "Comment 1 on Page 1, right of Cart", text: "A receipt here" });
      expect((yield* comments.list(id)).comments[0]).toMatchObject({ screenId: "page:page-1", screenName: "Page 1, right of Cart", x: 500, y: -20, target: null });
      expect(yield* Effect.flip(comments.add({ id, screenId: "page:gone", x: 1, y: 1, target: null, text: "c" }))).toMatchObject({ reason: "not-found" });
    }),
  ));

test("a place among screens is told by the nearest", () => {
  const s = (name: string, x: number) => ({ name, x, y: 0, width: 100, height: 100 });
  const at = (x: number, y: number) => besideIn([s("A", 0), s("B", 300)], { x, y });
  expect([at(120, 10), at(290, 10), at(10, -30), at(320, 400), at(50, 50), besideIn([], { x: 0, y: 0 })]).toEqual(["right of A", "left of B", "above A", "below B", "on A", null]);
});

test("a comment goes to the follower in the design's chat, and the turn's last words come back under it", () =>
  run(({ artifacts, comments, chat, tool, sql }) =>
    Effect.gen(function* () {
      yield* Effect.forkChild(comments.follow);
      const id = yield* designWithCart(tool);
      expect(yield* comments.list(id)).toEqual({ follower: "claude", comments: [] });
      const target = { label: "Pay", kind: "button" as const, selector: "button" };
      const first = yield* comments.add({ id, screenId: "cart", x: 9999, y: 12, target, text: " Shorter " });
      expect(designNoteOf(chat.calls[0]!)).toEqual({ artifactId: id, screenId: "cart", commentId: first, selector: "button", label: "Comment 1 on Cart, “Pay” button", text: "Shorter" });
      expect((yield* comments.list(id)).comments[0]).toMatchObject({ number: 1, x: 390, y: 12, target, sent: true, resolved: false });

      yield* turnRows(sql, "t1", chat.calls[0]!, "It is shorter.");
      yield* tool("design_edit", { design: id, screen: "cart", old_text: "Cart", new_text: "C" }, undefined, "t1");
      yield* PubSub.publish(chat.ended, { type: "turn-ended", threadId: "t1", turnId: "t1", outcome: "completed" } as ThreadActivity);
      yield* Effect.sleep(50);
      expect((yield* comments.list(id)).comments[0]!.messages.map((m) => [m.agent, m.text, m.version])).toEqual([[null, "Shorter", null], ["claude", "It is shorter.", 2]]);
      // Someone else's turn, or one that ended badly, writes nothing.
      yield* comments.reply(first, null, "Still long");
      yield* turnRows(sql, "t2", chat.calls[1]!, "half");
      yield* PubSub.publish(chat.ended, { type: "turn-ended", threadId: "t1", turnId: "t2", outcome: "interrupted" } as ThreadActivity);
      yield* Effect.sleep(50);
      expect((yield* comments.list(id)).comments[0]).toMatchObject({ sent: false, messages: { length: 3 } });
      expect((yield* artifacts.get(id)).artifact.version).toBe(2);
    }),
  ));

test("another follower switches the chat, a busy chat queues, nobody sends nothing, and a failed send can go again", () =>
  run(({ comments, chat, tool }) =>
    Effect.gen(function* () {
      const id = yield* designWithCart(tool);
      const add = (text: string) => comments.add({ id, screenId: "cart", x: 1, y: 1, target: null, text });
      yield* comments.setFollower(id, "nobody");
      const kept = yield* add("a");
      expect(chat.calls).toEqual([]);
      yield* comments.setFollower(id, "codex");
      chat.busy = true;
      yield* comments.send(kept);
      expect(chat.calls[0]).toBe("agent codex");
      expect(chat.calls[1]).toMatch(/^queued \[design-comment:/);
      chat.busy = false;
      chat.down = true;
      const lost = yield* add("b");
      expect((yield* comments.list(id)).comments.map((c) => [c.number, c.sent])).toEqual([[1, true], [2, false]]);
      expect(yield* Effect.flip(comments.send(lost))).toMatchObject({ reason: "not-sent" });
      expect(yield* Effect.flip(comments.add({ id, screenId: "gone", x: 1, y: 1, target: null, text: "c" }))).toMatchObject({ reason: "not-found" });
    }),
  ));

test("agents list, answer and resolve comments; an earlier version is restored as the newest", () =>
  run(({ artifacts, comments, tool }) =>
    Effect.gen(function* () {
      const id = yield* designWithCart(tool);
      yield* comments.add({ id, screenId: "cart", x: 1, y: 1, target: null, text: "Why?" });
      expect((yield* tool("design_comments", { design: id })).text).toContain("1. Cart\n   owner: Why?");
      expect((yield* tool("design_comments", { design: id }, "other")).isError).toBe(true);
      expect((yield* tool("design_comment_update", { design: id, comment: 7, reply: "x" })).isError).toBe(true);
      expect((yield* tool("design_comment_update", { design: id, comment: "1", reply: "Because.", resolved: true })).isError).toBe(false);
      expect((yield* comments.list(id)).comments[0]).toMatchObject({ resolved: true, messages: [{ agent: null }, { agent: "claude", text: "Because." }] });

      yield* tool("design_screen", { design: id, screen: "Cart", html: "<h1>Two</h1>" }, undefined, "later");
      expect((yield* artifacts.restore(id, 1)).version).toBe(3);
      expect(readFileSync(at(id, "v3", "cart.html"), "utf8")).toBe("<h1>Cart</h1>");
      expect((yield* artifacts.get(id)).versions[0]!.note).toBe("Restored version 1");
      expect(yield* Effect.flip(artifacts.restore(id, 9))).toMatchObject({ reason: "not-found" });
    }),
  ));

test("an agent takes out the screens and pages it names, as files it can copy", () =>
  run(({ tool, drawn, printed }) =>
    Effect.gen(function* () {
      const { id } = artifactOfToolResult((yield* tool("design_create", { title: "Shop", screens: "Cart\nPayment\nDone" })).text)!;
      yield* tool("design_screen", { design: id, screen: "Cart", html: "<p>Cart</p>" });
      yield* tool("design_screen", { design: id, screen: "Payment", html: "<p>Payment</p>" });
      yield* tool("design_page", { design: id, name: "Desktop", screens: "Desktop cart" });
      yield* tool("design_screen", { design: id, screen: "Desktop cart", html: "<p>Wide</p>" });
      const made: string[] = [];
      const take = (input: Record<string, string>) =>
        tool("design_export", { design: id, ...input }).pipe(
          Effect.map((r) => {
            expect(r.isError ? r.text : "").toBe("");
            const paths = r.text.split("\n").slice(1);
            made.push(...paths.map((p) => dirname(p)));
            return paths;
          }),
        );
      const names = (paths: readonly string[]) => paths.map((p) => basename(p));

      const two = yield* take({ screens: "payment\nCart", as: "png", scale: "3", background: "false" });
      expect(names(two)).toEqual(["Payment.png", "Cart.png"]);
      expect(readFileSync(two[1]!, "utf8")).toContain("<p>Cart</p>");
      expect(drawn.at(-1)).toMatchObject({ scale: 3, clear: true });
      expect(names(yield* take({ pages: "desktop", as: "svg" }))).toEqual(["Desktop cart.svg"]);
      expect(names(yield* take({ as: "html" }))).toEqual(["Cart.html", "Payment.html", "Desktop cart.html"]);
      expect(names(yield* take({ screens: "Cart", as: "zip" }))).toEqual(["Shop.zip"]);
      expect(names(yield* take({ screen: "Cart", as: "html" }))).toEqual(["Cart.html"]);
      const prints = printed.length;
      expect(names(yield* take({ screens: "Cart", pages: "Desktop", as: "pdf" }))).toEqual(["Shop.pdf"]);
      expect(printed.length - prints).toBe(2);
      for (const dir of made) rmSync(dir, { recursive: true, force: true });

      for (const [input, message] of [
        [{ screens: "Nope", as: "png" }, 'There is no screen "Nope"'],
        [{ screens: "Done", as: "pdf" }, DESIGN_COPY.notDrawn("Done")],
        [{ pages: "Nope", as: "png" }, 'There is no page "Nope"'],
        [{ as: "gif" }, "as must be one of png, svg, html, zip, pdf."],
        [{ as: "png", screens: "Cart", as_text: "true" }, "as_text is for one screen"],
        [{ as: "pdf", screens: "Cart", selector: "main" }, "One element can be"],
      ] as const) expect((yield* tool("design_export", { design: id, ...input })).text).toContain(message);
      expect((yield* tool("design_export", { design: id, as: "png" }, "other-project")).isError).toBe(true);
    }),
  ));

test("the owner's notes are told as they change, make no version, reach no agent's tool, and go with the design", () =>
  run(({ artifacts, stickies, tool, projectId, sql }) =>
    Effect.gen(function* () {
      const { id } = artifactOfToolResult((yield* tool("design_create", { title: "Shop", screens: "Cart" })).text)!;
      yield* tool("design_screen", { design: id, screen: "Cart", html: "<p>Cart</p>" });
      const before = (yield* artifacts.get(id)).artifact;
      const seen: (readonly string[])[] = [];
      yield* stickies.watch(id).pipe(Stream.runForEach((all) => Effect.sync(() => void seen.push(all.map((s) => s.text)))), Effect.forkScoped);
      const until = (n: number) => Effect.promise(() => vi.waitFor(() => expect(seen).toHaveLength(n)));
      yield* until(1);
      const note = { id: "n1", page: "page-1", x: 0, y: 0, width: 320, height: 160, font: 24, color: "yellow", text: "SECRET-NOTE" } as const;
      yield* stickies.put(id, note);
      yield* until(2);
      yield* stickies.put(id, { ...note, text: "SECRET-NOTE two", x: 40 });
      yield* until(3);
      expect(seen).toEqual([[], ["SECRET-NOTE"], ["SECRET-NOTE two"]]);
      expect((yield* artifacts.get(id)).artifact).toEqual(before);
      for (const [name, input] of [["artifact_read", { id }], ["artifact_read", { id, file: "design.json" }], ["artifact_list", {}], ["design_comments", { design: id }], ["design_find", { design: id, find: "SECRET-NOTE" }], ["design_people", { design: id }]] as const)
        expect((yield* tool(name, input)).text.replace("“SECRET-NOTE”", "").replace('"SECRET-NOTE"', "")).not.toContain("SECRET-NOTE");
      yield* artifacts.remove(projectId, id);
      expect(yield* sql`SELECT id FROM design_stickies`).toEqual([]);
      expect(yield* stickies.list(id).pipe(Effect.flip)).toMatchObject({ reason: "not-found" });
    }).pipe(Effect.scoped),
  ));

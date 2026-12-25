import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARTIFACT_MAX_FILES, artifactOfToolResult, DB_FILE, DEFAULT_CLAUDE_ACCOUNT_ID } from "@aftermath/contracts";
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, Layer } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import { migrations } from "../db/migrations.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { DESIGN_COPY } from "./design.js";
import { artifactToolsProvider, type ArtifactToolsTurn, READ_MAX_CHARS } from "./mcp-tools.js";
import { ARTIFACT_COPY, ARTIFACTS_DIR, type ArtifactsShape, makeArtifacts } from "./service.js";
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
  readonly projectId: string;
  readonly sql: SqlClient.SqlClient;
  readonly granted: { projectId: string; dir: string; entry: string }[];
  /** Calls a tool as an owner chat's turn would. */
  readonly tool: (name: string, input: Record<string, unknown>, projectId?: string, turnId?: string) => Effect.Effect<{ text: string; isError: boolean }>;
}

const run = <A>(body: (env: Env) => Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { id: projectId } = yield* Projects.insertOrGet({ name: "p", path: project });
      yield* Threads.insert({ id: "t1", projectId, title: "t", agent: "claude", model: "m", permissionMode: "ask", accountId: DEFAULT_CLAUDE_ACCOUNT_ID });
      const granted: Env["granted"] = [];
      const artifacts = makeArtifacts({
        dataDir,
        sql,
        renders: { grantArtifact: (p, dir, entry) => (granted.push({ projectId: p, dir, entry }), "/frame/x/index.html") },
      });
      const tool: Env["tool"] = (name, input, p = projectId, turnId = "turn-1") => {
        const turn: ArtifactToolsTurn = { threadId: "t1", turnId, projectId: p, caller: "local", cardTurn: false };
        return artifactToolsProvider(artifacts)(turn)[0]!.tools.find((t) => t.name === name)!.call(input);
      };
      return yield* body({ artifacts, projectId, sql, granted, tool });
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

test("owner chats get the tools, with every agent; a card's turn and a remote non-owner do not", () =>
  run(({ artifacts, tool, sql, projectId }) =>
    Effect.gen(function* () {
      const provider = artifactToolsProvider(artifacts);
      const turn: ArtifactToolsTurn = { threadId: "t1", turnId: "turn-1", projectId, caller: "local", cardTurn: false };
      expect(provider(turn).map((s) => s.name)).toEqual(["aftermath-artifacts"]);
      expect(provider({ ...turn, cardTurn: true })).toEqual([]);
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
      expect((yield* artifacts.screens(id, 1)).map((s) => [s.id, s.x, s.y, s.width, s.height, s.rev, s.url])).toEqual([
        ["cart", 0, 0, 390, 844, null, null],
        ["payment", 470, 0, 390, 844, null, null],
        ["done", 940, 0, 390, 844, null, null],
      ]);

      const drawn = yield* tool("design_screen", { design: id, screen: "cart", html: "<h1>Your cart</h1>" });
      expect(drawn.isError).toBe(false);
      expect(artifactOfToolResult(drawn.text), "the turn's version is already on show").toBeNull();
      expect(drawn.text).toContain(`[artifact-changed:${id}]`);
      expect(yield* artifacts.get(id)).toMatchObject({ artifact: { kind: "design", version: 1 }, screens: { total: 3, drawn: 1 } });
      expect((yield* artifacts.screens(id, 1))[0]!.url).toBe("/frame/x/cart.html");

      const edit = { design: id, screen: "Cart", old_text: "Your cart", new_text: "Cart" };
      const next = yield* tool("design_edit", { ...edit, note: "Shorter title" }, undefined, "turn-2");
      expect(artifactOfToolResult(next.text)).toEqual({ id, version: 2 });
      yield* tool("design_remove_screen", { design: id, screen: "done" }, undefined, "turn-2");
      const detail = yield* artifacts.get(id);
      expect(detail.versions.map((v) => [v.version, v.note])).toEqual([[2, "Shorter title"], [1, ""]]);
      expect(detail.screens).toEqual({ total: 2, drawn: 1 });
      expect([1, 2].map((v) => readFileSync(at(id, `v${v}`, "cart.html"), "utf8"))).toEqual(["<h1>Your cart</h1>", "<h1>Cart</h1>"]);
      expect((yield* artifacts.screens(id, 1)).map((s) => s.name)).toEqual(["Cart", "Payment", "Done"]);

      // Brought back, it is a version of its own: the same turn's next change does not draw into it.
      yield* tool("artifact_restore", { artifact: id, version: 1 }, undefined, "turn-2");
      expect(artifactOfToolResult((yield* tool("design_screen", { design: id, screen: "Help", html: "x" }, undefined, "turn-2")).text)?.version).toBe(4);
      expect((yield* artifacts.screens(id, 4)).at(-1)).toMatchObject({ id: "help", x: 1410 });
      expect((yield* tool("artifact_read", { artifact: id })).text).toContain('"name": "Payment"');
    }),
  ));

test("a design refuses what it cannot draw, and nothing changes", () =>
  run(({ artifacts, tool }) =>
    Effect.gen(function* () {
      const { id } = artifactOfToolResult((yield* tool("design_create", { title: "a", screens: '["Çay & kahve","Çay kahve","../x"]' })).text)!;
      expect((yield* artifacts.screens(id, 1)).map((s) => s.id)).toEqual(["cay-kahve", "cay-kahve-2", "x"]);
      yield* tool("design_screen", { design: id, screen: "x", html: "<p>a</p><p>a</p>" });
      const before = (yield* artifacts.get(id)).artifact;
      const page = artifactOfToolResult((yield* tool("artifact_publish", { title: "p", html: "x" })).text)!.id;
      const refusals: [string, Record<string, unknown>, string][] = [
        ["design_edit", { screen: "x", old_text: "<p>a</p>", new_text: "b" }, DESIGN_COPY.manyMatches(2)],
        ["design_edit", { screen: "x", old_text: "zzz", new_text: "b" }, DESIGN_COPY.noMatch],
        ["design_edit", { screen: "cay-kahve", old_text: "a", new_text: "b" }, DESIGN_COPY.notDrawn("Çay & kahve")],
        ["design_screen", { screen: "x", width: "9000" }, DESIGN_COPY.size],
        ["design_screen", { screen: "x", x: "left" }, DESIGN_COPY.place],
        ["design_screen", { design: page, screen: "x", html: "x" }, ARTIFACT_COPY.notDesign],
        ["design_screen", { design: "nope", screen: "x", html: "x" }, ARTIFACT_COPY.notFound],
        ["artifact_publish", { artifact: id, html: "x" }, ARTIFACT_COPY.isDesign],
        ["design_create", { title: "b", screens: " " }, DESIGN_COPY.noScreens],
      ];
      for (const [name, input, message] of refusals) expect(yield* tool(name, { design: id, ...input }), name).toEqual({ text: message, isError: true });
      expect((yield* tool("design_remove_screen", { design: id, screen: "nope" })).isError).toBe(true);
      expect((yield* artifacts.get(id)).artifact).toEqual(before);
      expect(yield* Effect.flip(artifacts.grant(id, 1))).toMatchObject({ reason: "not-found" });
      expect(yield* Effect.flip(artifacts.screens(page, 1))).toMatchObject({ reason: "not-found" });
    }),
  ));

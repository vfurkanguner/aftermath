import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactOfToolResult, DEFAULT_CLAUDE_ACCOUNT_ID, DESIGN_MAX_SCREENS, DESIGN_STICKIES_MAX } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import type { Bucket } from "../../../../infra/auth-worker/src/env.js";
import { ISSUER, setup } from "../../../../infra/auth-worker/test/harness.js";
import { makeAccountClient } from "../auth/account-client.js";
import { makeAccountTokenStore } from "../auth/account-token.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { artifactToolsProvider } from "./mcp-tools.js";
import { type ArtifactsShape, makeArtifacts } from "./service.js";
import { type ArtifactSharesShape, makeArtifactShares } from "./shares.js";
import { type DesignStickiesShape, makeDesignStickies } from "./stickies.js";

/** Sharing by link: this Mac's side against the real auth Worker's routes, with R2 in memory. */

const SHARE = "https://share.example.test";
let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "artifact-shares-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface Env {
  readonly artifacts: ArtifactsShape;
  readonly shares: ArtifactSharesShape;
  readonly stickies: DesignStickiesShape;
  /** What the server has of the one share: its screens and its files' paths. */
  readonly online: () => { readonly screens: { readonly name: string; readonly file: string; readonly y: number }[]; readonly files: readonly string[] };
  readonly projectId: string;
  readonly objects: Map<string, Uint8Array>;
  readonly net: { down: boolean };
  /** Signs this Mac in to another account (null: out). */
  readonly signIn: (who: string | null) => Promise<void>;
  readonly tool: (name: string, input: Record<string, unknown>) => Effect.Effect<{ text: string; isError: boolean }>;
  readonly links: () => number;
}

const run = async (body: (env: Env) => Effect.Effect<void, unknown, SqlClient.SqlClient>): Promise<void> => {
  const objects = new Map<string, Uint8Array>();
  const r2: Bucket = {
    put: async (key, value) => void objects.set(key, Uint8Array.from(value)),
    get: async () => null,
    delete: async (key) => void objects.delete(key),
  };
  const w = await setup({ SHARES: r2, SHARE_URL: SHARE, AUTH_URL: ISSUER });
  const refreshOf = async (sub: string) => (await w.tokensFor({ sub, email: `${sub}@example.com`, email_verified: true })).refresh_token;
  const net = { down: false };
  const tokens = makeAccountTokenStore(await refreshOf("ada"), null);
  const client = makeAccountClient({ authUrl: ISSUER, tokens, log: () => undefined, fetch: (url, init) => (net.down ? Promise.reject(new Error("down")) : w.call(url.slice(ISSUER.length), init)) });
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { id: projectId } = yield* Projects.insertOrGet({ name: "p", path: dir });
      yield* Threads.insert({ id: "t1", projectId, title: "t", agent: "claude", model: "m", permissionMode: "ask", accountId: DEFAULT_CLAUDE_ACCOUNT_ID });
      const artifacts = makeArtifacts({ dataDir: dir, sql, renders: { grantArtifact: () => "" } });
      const stickies = makeDesignStickies({ sql, artifacts });
      const shares = makeArtifactShares({ sql, artifacts, stickies, request: (...args) => Effect.promise(async () => (tokens.get() === null ? undefined : client.shareRequest(...args))) });
      const server = artifactToolsProvider(artifacts, {} as never, shares, { peers: () => [] })({ threadId: "t1", turnId: "u1", projectId, caller: "local", cardTurn: false })[0]!;
      yield* body({
        artifacts,
        shares,
        stickies,
        online: () => {
          const row = w.sqlite.prepare("SELECT screens_json AS screens, files_json AS files FROM shares").get() as { screens: string; files: string };
          return { screens: JSON.parse(row.screens), files: (JSON.parse(row.files) as { path: string }[]).map((f) => f.path) };
        },
        projectId,
        objects,
        net,
        signIn: async (who) => {
          tokens.set(who === null ? null : await refreshOf(who));
          client.reset();
        },
        tool: (name, input) => server.tools.find((t) => t.name === name)!.call(input),
        links: () => Number(w.sqlite.prepare("SELECT COUNT(*) AS n FROM shares").get()!.n),
      });
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};
const page = (env: Env, html: string, artifactId?: string) =>
  env.artifacts.publish({ threadId: "t1", projectId: env.projectId, title: "Report", html, ...(artifactId === undefined ? {} : { artifactId }) });
const reason = <A, R>(effect: Effect.Effect<A, { readonly reason: string }, R>) =>
  effect.pipe(
    Effect.as("done"),
    Effect.catch((e) => Effect.succeed(e.reason)),
  );
const text = (bytes: Uint8Array | undefined): string => Buffer.from(bytes ?? []).toString("utf8");

test("shares the newest version, updates behind the same link, and ends it", () =>
  run((env) =>
    Effect.gen(function* () {
      const a = yield* page(env, "<p>öne</p>");
      expect(yield* env.shares.get(a.id)).toBeNull();
      const first = yield* env.shares.share(a.id);
      expect(first).toMatchObject({ version: 1, updatedMs: a.updatedMs });
      expect(first.url.startsWith(`${SHARE}/`)).toBe(true);
      expect([...env.objects.values()].map(text)).toEqual(["<p>öne</p>"]);
      yield* page(env, "two", a.id);
      // A new version stays on this Mac until it is shared.
      expect([...env.objects.values()].map(text)).toEqual(["<p>öne</p>"]);
      const second = yield* env.shares.share(a.id);
      expect(second).toMatchObject({ url: first.url, version: 2 });
      expect([...env.objects.values()].map(text)).toEqual(["two"]);
      yield* env.shares.unshare(a.id);
      expect(yield* env.shares.get(a.id)).toBeNull();
      expect([env.objects.size, env.links()]).toEqual([0, 0]);
    }),
  ));

test("a design shares its drawn screens only", () =>
  run((env) =>
    Effect.gen(function* () {
      const base = { threadId: "t1", turnId: "u1", projectId: env.projectId };
      const { artifact } = yield* env.artifacts.design({ ...base, title: "Checkout", change: { do: "plan", names: ["Cart", "Pay"] } });
      expect(yield* reason(env.shares.share(artifact.id))).toBe("nothing-drawn");
      yield* env.artifacts.design({ ...base, artifactId: artifact.id, change: { do: "screen", screen: "Pay", html: "<p>pay</p>" } });
      yield* env.shares.share(artifact.id);
      expect([...env.objects.values()].map(text)).toEqual(["<p>pay</p>"]);
    }),
  ));

test("signed out, offline and another account's link are told apart, and none loses the link", () =>
  run((env) =>
    Effect.gen(function* () {
      const a = yield* page(env, "x");
      yield* Effect.promise(() => env.signIn(null));
      expect(yield* reason(env.shares.share(a.id))).toBe("signed-out");
      yield* Effect.promise(() => env.signIn("ada"));
      const { url } = yield* env.shares.share(a.id);
      env.net.down = true;
      expect(yield* reason(env.shares.unshare(a.id))).toBe("offline");
      env.net.down = false;
      yield* Effect.promise(() => env.signIn("bo"));
      expect(yield* reason(env.shares.share(a.id))).toBe("other-account");
      expect(yield* reason(env.shares.unshare(a.id))).toBe("other-account");
      expect((yield* env.shares.get(a.id))?.url).toBe(url);
    }),
  ));

test("deleting ends the link first; a link left by a removed project ends at the next boot", () =>
  run((env) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const a = yield* page(env, "a");
      const b = yield* page(env, "b");
      yield* env.shares.share(a.id);
      yield* env.shares.share(b.id);
      env.net.down = true;
      const refused = yield* env.tool("artifact_delete", { artifact: a.id });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("did not answer");
      expect((yield* env.artifacts.get(a.id)).artifact.id).toBe(a.id);
      env.net.down = false;
      expect((yield* env.tool("artifact_delete", { artifact: a.id })).isError).toBe(false);
      expect(env.links()).toBe(1);
      yield* sql`DELETE FROM artifacts WHERE id = ${b.id}`;
      env.net.down = true;
      yield* env.shares.sweep;
      expect(env.links()).toBe(1);
      env.net.down = false;
      yield* env.shares.sweep;
      expect([env.links(), env.objects.size]).toEqual([0, 0]);
    }),
  ));

test("an agent shares and stops sharing, in its own project only", () =>
  run((env) =>
    Effect.gen(function* () {
      const a = yield* page(env, "a");
      const shared = yield* env.tool("artifact_share", { artifact: a.id });
      expect(shared.text).toContain((yield* env.shares.get(a.id))!.url);
      expect(yield* reason(env.shares.share(a.id, "another-project"))).toBe("not-found");
      expect((yield* env.tool("artifact_unshare", { artifact: a.id })).isError).toBe(false);
      expect(env.links()).toBe(0);
    }),
  ));

test("an agent sets who a link opens for only as told, and invites nobody", () =>
  run((env) =>
    Effect.gen(function* () {
      const a = yield* page(env, "a");
      const access = Effect.map(env.shares.sharing(a.id), (s) => s.access);
      expect((yield* env.tool("artifact_share", { artifact: a.id, access: "bo@example.com" })).isError).toBe(true);
      expect(env.links()).toBe(0);
      expect((yield* env.tool("artifact_share", { artifact: a.id })).text).toContain("owner alone");
      expect(yield* access).toBe("invited");
      expect((yield* env.tool("artifact_share", { artifact: a.id, access: "anyone", add: "bo@example.com" })).text).toContain("anyone with the link");
      expect(yield* env.shares.sharing(a.id)).toMatchObject({ access: "anyone", people: [] });
      // No organization to open it for: said beside the link, and nothing changed.
      expect((yield* env.tool("artifact_share", { artifact: a.id, access: "organization" })).text).toMatch(/https?:.*\n.*NOT be changed.*no organization/);
      expect(yield* access).toBe("anyone");
      expect((yield* env.tool("artifact_share", { artifact: a.id, access: "invited" })).isError).toBe(false);
      expect(yield* access).toBe("invited");
    }),
  ));

test("a new link opens for nobody else, and who it opens for is read and changed on the account's server", () =>
  run((env) =>
    Effect.gen(function* () {
      const a = yield* page(env, "a");
      expect(yield* reason(env.shares.sharing(a.id))).toBe("not-found");
      yield* env.shares.share(a.id);
      expect(yield* env.shares.sharing(a.id)).toMatchObject({ access: "invited", people: [] });
      expect(yield* env.shares.sharing(a.id, { access: "anyone", add: ["cy@example.com"] })).toMatchObject({ access: "anyone", people: ["cy@example.com"], unsent: [] });
      // An update keeps it.
      yield* env.shares.share(a.id);
      expect((yield* env.shares.sharing(a.id)).access).toBe("anyone");
      expect(yield* reason(env.shares.sharing(a.id, { add: Array.from({ length: 100 }, (_, i) => `p${i}@example.com`) }))).toBe("people-full");
      expect(yield* reason(env.shares.sharing(a.id, { add: ["nope"] }))).toBe("refused");
      env.net.down = true;
      expect(yield* reason(env.shares.sharing(a.id))).toBe("offline");
      env.net.down = false;
      yield* Effect.promise(() => env.signIn("bo"));
      expect(yield* reason(env.shares.sharing(a.id))).toBe("other-account");
      yield* Effect.promise(() => env.signIn(null));
      expect(yield* reason(env.shares.sharing(a.id))).toBe("signed-out");
    }),
  ));

const NOTE = { id: "n1", page: "page-1", x: 20, y: -200, width: 320, height: 160, font: 24, color: "yellow", text: "Ask <Deniz>\n& the team" } as const;

test("the owner's notes go on a design's link, and a change to them makes the link an older state", () =>
  run(({ shares, stickies, tool, online, objects }) =>
    Effect.gen(function* () {
      const { id } = artifactOfToolResult((yield* tool("design_create", { title: "Shop", screens: "Cart" })).text)!;
      yield* tool("design_screen", { design: id, screen: "Cart", html: "<p>Cart</p>" });
      yield* shares.share(id);
      expect(yield* shares.get(id)).not.toHaveProperty("notesChanged");
      yield* stickies.put(id, NOTE);
      expect(yield* shares.get(id)).toMatchObject({ notesChanged: true });
      yield* shares.share(id);
      expect(yield* shares.get(id)).not.toHaveProperty("notesChanged");
      // The note began 200 above the screen.
      const [cart, note] = online().screens;
      expect([cart!.name, note!.name, cart!.y - note!.y]).toEqual(["Cart", "Note", 200]);
      expect(online().files).toEqual([cart!.file, "notes/n1.html"]);
      const bytes = Buffer.from([...objects.values()][0]!).toString("utf8");
      expect(bytes).toContain("Ask &lt;Deniz&gt;\n&amp; the team");
      yield* stickies.remove(id, "n1");
      expect(yield* shares.get(id)).toMatchObject({ notesChanged: true });
    }),
  ));

test("a full design and all its notes fit on a link", () =>
  run(({ shares, stickies, tool, online }) =>
    Effect.gen(function* () {
      const names = Array.from({ length: DESIGN_MAX_SCREENS }, (_, i) => `S${i}`);
      const { id } = artifactOfToolResult((yield* tool("design_create", { title: "Full", screens: names.join("\n") })).text)!;
      for (const screen of names) yield* tool("design_screen", { design: id, screen, html: "<p>x</p>" });
      for (let i = 0; i < DESIGN_STICKIES_MAX; i++) yield* stickies.put(id, { ...NOTE, id: `n${i}` });
      expect(yield* stickies.put(id, { ...NOTE, id: "one-more" }).pipe(Effect.flip)).toMatchObject({ reason: "refused" });
      yield* stickies.put(id, { ...NOTE, id: "n0", text: "again" });
      yield* shares.share(id);
      expect(online().screens).toHaveLength(DESIGN_MAX_SCREENS + DESIGN_STICKIES_MAX);
    }),
  ));

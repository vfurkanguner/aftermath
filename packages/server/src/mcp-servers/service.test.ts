import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ManagedMcpServerInput, SERVER_TO_SHELL } from "@aftermath/contracts";
import { Effect, Layer, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import { followMcpSecretsKept, makeMcpSecretStore } from "./secrets.js";
import { mcpServersLayer, McpServersService } from "./service.js";

const root = mkdtempSync(join(tmpdir(), "aftermath-mcp-servers-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const SECRET = "sk-very-secret-value-123";

const stdio = (over: Partial<ManagedMcpServerInput> = {}): ManagedMcpServerInput => ({
  name: "tracker",
  transport: "stdio",
  command: "node",
  args: ["server.js"],
  url: "",
  env: [
    { key: "API_TOKEN", secret: true, value: SECRET },
    { key: "MODE", secret: false, value: "fast" },
  ],
  headers: [],
  ...over,
});

/** A fresh database, project folder, fake home and secret store; `posted` collects the shell messages. */
const setup = (name: string, initialSecrets?: Record<string, string>) => {
  const dir = join(root, name);
  const project = join(dir, "repo");
  const home = join(dir, "home");
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
  const posted: SERVER_TO_SHELL[] = [];
  const secrets = makeMcpSecretStore(initialSecrets, (m) => posted.push(m));
  const db = dbLayer(dir);
  const layer = mcpServersLayer({ secrets, home }).pipe(Layer.provideMerge(db));
  const run = <A, E>(f: (s: McpServersService["Service"], projectId: string) => Effect.Effect<A, E, SqlClient.SqlClient>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const p = yield* Projects.insertOrGet({ name: "repo", path: project });
        return yield* f(yield* McpServersService, p.id);
      }).pipe(Effect.provide(layer)) as Effect.Effect<A, never>,
    );
  return { dir, project, home, posted, secrets, run };
};

test("a secret value goes to the store and the shell, never to the row or the answer", async () => {
  const t = setup("secret");
  const saved = await t.run((s, pid) => s.save(pid, undefined, stdio()));
  expect(JSON.stringify(saved)).not.toContain(SECRET);
  expect(saved.env).toEqual([
    { key: "API_TOKEN", secret: true, set: true },
    { key: "MODE", secret: false, value: "fast", set: true },
  ]);
  expect(t.secrets.get(saved.id, "env", "API_TOKEN")).toBe(SECRET);
  expect(t.posted).toEqual([{ type: "mcp-secrets", values: { [`${saved.id}/env/API_TOKEN`]: SECRET } }]);
  const rows = await t.run(() =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ envJson: string }>`SELECT env_json AS envJson FROM project_mcp_servers`),
  );
  expect(JSON.stringify(rows)).not.toContain(SECRET);
  const listed = await t.run((s, pid) => s.list(pid));
  expect(JSON.stringify(listed)).not.toContain(SECRET);
  // The turn gets the value.
  const turn = await t.run((s, pid) => s.turnServers(pid));
  expect(turn).toEqual({ tracker: { type: "stdio", command: "node", args: ["server.js"], env: { API_TOKEN: SECRET, MODE: "fast" } } });
});

test("an edit without a secret's value keeps it; a removed key or server drops it", async () => {
  const t = setup("edit");
  const saved = await t.run((s, pid) => s.save(pid, undefined, stdio()));
  await t.run((s, pid) =>
    s.save(pid, saved.id, stdio({ env: [{ key: "API_TOKEN", secret: true }, { key: "OTHER", secret: true, value: "two" }] })),
  );
  expect(t.secrets.get(saved.id, "env", "API_TOKEN")).toBe(SECRET);
  expect(t.secrets.get(saved.id, "env", "OTHER")).toBe("two");
  await t.run((s, pid) => s.save(pid, saved.id, stdio({ env: [{ key: "OTHER", secret: true }] })));
  expect(t.secrets.has(saved.id, "env", "API_TOKEN")).toBe(false);
  await t.run((s, pid) => s.remove(pid, saved.id));
  expect(t.secrets.has(saved.id, "env", "OTHER")).toBe(false);
  expect(t.posted.at(-1)).toEqual({ type: "mcp-secrets", values: {} });
});

test("a new secret without a value, a bad name or a clash is refused", async () => {
  const t = setup("invalid");
  const fail = (input: ManagedMcpServerInput, id?: string) =>
    t.run((s, pid) => s.save(pid, id, input).pipe(Effect.flip, Effect.map((e) => (e._tag === "McpServerInvalid" ? e.message : e._tag))));
  expect(await fail(stdio({ env: [{ key: "API_TOKEN", secret: true }] }))).toBe("API_TOKEN needs a value.");
  // 'Add variable' with a key and no value: an empty secret is refused, not stored as "".
  expect(await fail(stdio({ env: [{ key: "API_TOKEN", secret: true, value: "" }] }))).toBe("API_TOKEN needs a value.");
  expect(await fail(stdio({ name: "aftermath-board" }))).toContain("Aftermath uses itself");
  expect(await fail(stdio({ name: "has space" }))).toContain("letters, digits");
  await t.run((s, pid) => s.save(pid, undefined, stdio()));
  expect(await fail(stdio())).toBe("There is already a server named tracker.");
  expect(t.posted).toHaveLength(1);
});

test("disabled servers stay off turns; enabled ones override the configured server of that name", async () => {
  const t = setup("enabled");
  writeFileSync(join(t.project, ".mcp.json"), JSON.stringify({ mcpServers: { tracker: { command: "old" }, docs: { type: "http", url: "https://d" } } }));
  writeFileSync(join(t.home, ".claude.json"), JSON.stringify({ mcpServers: { mine: { type: "claudeai-proxy", url: "x" } } }));
  const saved = await t.run((s, pid) => s.save(pid, undefined, stdio()));
  let list = await t.run((s, pid) => s.list(pid));
  expect(list.configured.map((c) => [c.name, c.source, c.transport, c.overridden])).toEqual([
    ["tracker", "repo", "stdio", true],
    ["docs", "repo", "http", false],
    ["mine", "user", "other", false],
  ]);
  expect(list.managed[0]?.inRepo).toBe(true);
  await t.run((s, pid) => s.setEnabled(pid, saved.id, false));
  expect(await t.run((s, pid) => s.turnServers(pid))).toEqual({});
  expect(await t.run((s, pid) => s.connection(pid, "tracker"))).toBeNull();
  list = await t.run((s, pid) => s.list(pid));
  expect(list.configured[0]?.overridden).toBe(false);
});

test("the CLI's status shows on the server's row once a chat ran", async () => {
  const t = setup("status");
  await t.run((s, pid) => s.save(pid, undefined, stdio()));
  const list = await t.run((s, pid) =>
    Effect.gen(function* () {
      s.noteStatus(pid, [{ name: "tracker", status: "connected" }], { ownerChat: true });
      return yield* s.list(pid);
    }),
  );
  expect(list.managed[0]?.status).toBe("connected");
});

test("a card's or grantee's turn never paints the managed row (it may run the repo's server of that name)", async () => {
  const t = setup("status-owner-only");
  await t.run((s, pid) => s.save(pid, undefined, stdio()));
  const list = await t.run((s, pid) =>
    Effect.gen(function* () {
      s.noteStatus(pid, [{ name: "tracker", status: "connected" }], { ownerChat: true });
      s.noteStatus(pid, [{ name: "tracker", status: "failed" }], { ownerChat: false });
      return yield* s.list(pid);
    }),
  );
  expect(list.managed[0]?.status).toBe("connected");
});

test("share writes the previewed entry with placeholders, keeps the file's other keys, and refuses a stale preview", async () => {
  const t = setup("share");
  writeFileSync(join(t.project, ".mcp.json"), JSON.stringify({ note: "keep", mcpServers: { docs: { type: "http", url: "https://d" } } }));
  const saved = await t.run((s, pid) => s.save(pid, undefined, stdio()));
  const preview = await t.run((s, pid) => s.previewShare(pid, saved.id));
  expect(preview.content).not.toContain(SECRET);
  expect(preview.placeholders).toEqual(["API_TOKEN"]);
  expect(preview.replaces).toBe(false);
  expect(JSON.parse(preview.content)).toEqual({
    note: "keep",
    mcpServers: {
      docs: { type: "http", url: "https://d" },
      tracker: { command: "node", args: ["server.js"], env: { API_TOKEN: "${API_TOKEN}", MODE: "fast" } },
    },
  });
  // The file changed after the preview: nothing is written.
  writeFileSync(join(t.project, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
  const stale = await t.run((s, pid) => s.share(pid, saved.id, preview.content).pipe(Effect.flip));
  expect(stale._tag).toBe("McpShareFailed");
  expect(readFileSync(join(t.project, ".mcp.json"), "utf8")).toBe(JSON.stringify({ mcpServers: {} }));
  const fresh = await t.run((s, pid) => s.previewShare(pid, saved.id));
  await t.run((s, pid) => s.share(pid, saved.id, fresh.content));
  expect(readFileSync(join(t.project, ".mcp.json"), "utf8")).toBe(fresh.content);
  expect((await t.run((s, pid) => s.list(pid))).managed[0]?.inRepo).toBe(true);
});

test("an empty value never overwrites a stored secret", async () => {
  const t = setup("empty-secret");
  const saved = await t.run((s, pid) => s.save(pid, undefined, stdio()));
  const refused = await t.run((s, pid) => s.save(pid, saved.id, stdio({ env: [{ key: "API_TOKEN", secret: true, value: "" }] })).pipe(Effect.flip));
  expect(refused._tag).toBe("McpServerInvalid");
  expect(t.secrets.get(saved.id, "env", "API_TOKEN")).toBe(SECRET);
});

test("share keeps an existing .mcp.json's permissions; a new one is 0644", async () => {
  const t = setup("share-mode");
  const saved = await t.run((s, pid) => s.save(pid, undefined, stdio()));
  const file = join(t.project, ".mcp.json");
  const fresh = await t.run((s, pid) => s.previewShare(pid, saved.id));
  await t.run((s, pid) => s.share(pid, saved.id, fresh.content));
  expect(statSync(file).mode & 0o777).toBe(0o644);
  chmodSync(file, 0o600);
  const again = await t.run((s, pid) => s.previewShare(pid, saved.id));
  await t.run((s, pid) => s.share(pid, saved.id, again.content));
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

test("share refuses a .mcp.json that is a link or not a JSON object", async () => {
  const t = setup("share-guard");
  const saved = await t.run((s, pid) => s.save(pid, undefined, stdio()));
  writeFileSync(join(t.dir, "elsewhere.json"), "{}");
  symlinkSync(join(t.dir, "elsewhere.json"), join(t.project, ".mcp.json"));
  expect((await t.run((s, pid) => s.previewShare(pid, saved.id).pipe(Effect.flip)))._tag).toBe("McpShareFailed");
  rmSync(join(t.project, ".mcp.json"));
  writeFileSync(join(t.project, ".mcp.json"), "[1]");
  expect((await t.run((s, pid) => s.previewShare(pid, saved.id).pipe(Effect.flip)))._tag).toBe("McpShareFailed");
});

test("values of servers that no longer exist are dropped at start", async () => {
  const t = setup("orphans", { "gone/env/X": "1" });
  await t.run((s, pid) => s.list(pid));
  expect(t.secrets.has("gone", "env", "X")).toBe(false);
});

test("a save the Keychain refused shows as not kept until a later save is kept", async () => {
  // Follow-ups batch 4: the main answers every save; a locked Keychain is told, not silent.
  const t = setup("kept");
  expect((await t.run((s, pid) => s.list(pid))).secretsKept).toBe(true);
  await Effect.runPromise(followMcpSecretsKept(t.secrets, Stream.make({ type: "mcp-secrets-kept" as const, kept: false })));
  expect((await t.run((s, pid) => s.list(pid))).secretsKept).toBe(false);
  await Effect.runPromise(followMcpSecretsKept(t.secrets, Stream.make({ type: "mcp-secrets-kept" as const, kept: true })));
  expect((await t.run((s, pid) => s.list(pid))).secretsKept).toBe(true);
  // Without a desktop main nothing is ever kept, whatever is said.
  const alone = makeMcpSecretStore(undefined, null);
  alone.setKept(true);
  expect(alone.kept).toBe(false);
});

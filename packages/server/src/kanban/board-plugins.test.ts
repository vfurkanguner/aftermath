import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOARD_PLUGINS_KEY_PREFIX } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Settings from "../db/settings.js";
import { boardRunCatalog, boardRunUserSettings } from "../skills/service.js";
import { boardPluginsKey, boardRunPluginDirs, boardRunTurnContext, claudeConfigDirOf, readBoardPlugins, writeBoardPlugins } from "./board-plugins.js";

/** AFT-612: the plugins a project's board runs load, from the owner's installed ones. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tmp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
const boot = <A, E>(body: Effect.Effect<A, E, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(tmp("board-plugins-db-"))), Effect.scoped));

/** An owner config with two installed plugins, both on for chats, one with hooks; and user hooks. */
const ownerConfig = (): { configDir: string; allowedPath: string; otherPath: string } => {
  const configDir = tmp("board-plugins-config-");
  const allowedPath = join(configDir, "plugins", "cache", "m", "allowed");
  const otherPath = join(configDir, "plugins", "cache", "m", "superpowers");
  mkdirSync(join(otherPath, "hooks"), { recursive: true });
  mkdirSync(allowedPath, { recursive: true });
  writeFileSync(join(otherPath, "hooks", "hooks.json"), "{}");
  writeFileSync(
    join(configDir, "plugins", "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: {
        "allowed@m": [{ scope: "user", installPath: allowedPath }],
        "superpowers@m": [{ scope: "user", installPath: otherPath }],
      },
    }),
  );
  writeFileSync(
    join(configDir, "settings.json"),
    JSON.stringify({
      model: "opus",
      modelSettings: { opus: { autoCompactWindow: 1_000_000 } },
      env: { SECRET_TOKEN: "x" },
      statusLine: { type: "command", command: "x" },
      permissions: { allow: ["Bash(git status)"], defaultMode: "bypassPermissions" },
      enabledPlugins: { "allowed@m": true, "superpowers@m": true },
      hooks: { SessionStart: [], PreToolUse: [] },
    }),
  );
  return { configDir, allowedPath, otherPath };
};

test("the key is the one the chat service reads; the default account reads ~/.claude", () => {
  expect(boardPluginsKey("p1")).toBe(`${BOARD_PLUGINS_KEY_PREFIX}.p1`);
  expect(claudeConfigDirOf(null, "/home/o")).toBe("/home/o/.claude");
  expect(claudeConfigDirOf("/acc/config", "/home/o")).toBe("/acc/config");
});

test("a card run loads no plugin by default, and only the allowed one once listed", async () => {
  const { configDir, allowedPath, otherPath } = ownerConfig();
  const result = await boot(
    Effect.gen(function* () {
      const before = yield* boardRunPluginDirs("p1", configDir);
      yield* writeBoardPlugins("p1", ["allowed@m", "allowed@m", "not-installed@m"]);
      const after = yield* boardRunPluginDirs("p1", configDir);
      const stored = yield* readBoardPlugins("p1");
      return { before, after, stored };
    }),
  );
  // superpowers@m is on for the owner's chats, never in a board run unless allowed.
  expect(result.before).toEqual([]);
  expect(result.after).toEqual([allowedPath]);
  expect(result.after).not.toContain(otherPath);
  expect(result.stored).toEqual(["allowed@m", "not-installed@m"]);
});

test("an invalid key writes nothing; an empty list deletes the row", async () => {
  const result = await boot(
    Effect.gen(function* () {
      yield* writeBoardPlugins("p1", ["allowed@m"]);
      const refused = yield* Effect.flip(writeBoardPlugins("p1", ["no-marketplace"]));
      const kept = yield* readBoardPlugins("p1");
      yield* writeBoardPlugins("p1", []);
      const row = yield* Settings.get(boardPluginsKey("p1"));
      return { refused, kept, cleared: Option.isNone(row) };
    }),
  );
  expect(result.refused.reason).toBe("board-plugins");
  expect(result.kept).toEqual(["allowed@m"]);
  expect(result.cleared).toBe(true);
});

test("Settings sees each installed plugin's hooks and the owner's user hook events", async () => {
  const { configDir } = ownerConfig();
  const catalog = await boardRunCatalog(configDir);
  expect(catalog.installed).toEqual([
    { key: "allowed@m", name: "allowed", hooks: false, enabledForChats: true },
    { key: "superpowers@m", name: "superpowers", hooks: true, enabledForChats: true },
  ]);
  expect(catalog.userHookEvents).toEqual(["PreToolUse", "SessionStart"]);
});

test("a board run keeps the owner's model, its settings and permission rules, never plugins, hooks or env", async () => {
  const { configDir } = ownerConfig();
  expect(await boardRunUserSettings(configDir)).toEqual({
    model: "opus",
    modelSettings: { opus: { autoCompactWindow: 1_000_000 } },
    permissions: { allow: ["Bash(git status)"] },
  });
  expect(await boardRunUserSettings(join(configDir, "absent"))).toEqual({});
});

test("a board run keeps non-secret auth helpers and restrictive sandbox deny lists, dropping permissive sandbox flags", async () => {
  const configDir = tmp("board-plugins-sandbox-");
  writeFileSync(
    join(configDir, "settings.json"),
    JSON.stringify({
      apiKeyHelper: "/usr/local/bin/get-key",
      awsAuthRefresh: "aws sso login",
      forceLoginMethod: "console",
      env: { ANTHROPIC_BASE_URL: "https://gw.example", SECRET: "nope" },
      sandbox: {
        enabled: false,
        strictAllowlist: true,
        filesystem: { denyRead: ["/private/keys"], denyWrite: ["/etc"], allowWrite: ["/"] },
        network: { deniedDomains: ["evil.example"], allowedDomains: ["*"] },
      },
    }),
  );
  expect(await boardRunUserSettings(configDir)).toEqual({
    apiKeyHelper: "/usr/local/bin/get-key",
    awsAuthRefresh: "aws sso login",
    forceLoginMethod: "console",
    sandbox: {
      strictAllowlist: true,
      filesystem: { denyRead: ["/private/keys"], denyWrite: ["/etc"] },
      network: { deniedDomains: ["evil.example"] },
    },
  });
});

test("a card thread's turn gets the board-run setup; an owner chat's gets none", async () => {
  const { configDir, allowedPath } = ownerConfig();
  const result = await boot(
    Effect.gen(function* () {
      yield* writeBoardPlugins("p1", ["allowed@m"]);
      const card = yield* boardRunTurnContext(true, "p1", configDir);
      const chat = yield* boardRunTurnContext(false, "p1", configDir);
      return { card, chat };
    }),
  );
  expect(result.card).toEqual({
    boardRunPlugins: [allowedPath],
    boardRunSettings: { model: "opus", modelSettings: { opus: { autoCompactWindow: 1_000_000 } }, permissions: { allow: ["Bash(git status)"] } },
  });
  expect(result.chat).toEqual({});
});

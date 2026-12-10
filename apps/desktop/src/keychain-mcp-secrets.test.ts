import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

/*
 * MCP secrets at rest (Settings › MCP servers): a Keychain that does not work when the server
 * starts must never cost the stored values of other servers. The file-backed test stand-in plays
 * the Keychain; its `refuse` file is a locked Keychain.
 */

vi.mock("electron", () => ({ app: { isPackaged: false }, safeStorage: {} }));
vi.mock("./window.js", () => ({ e2eHidden: () => false, isAppPage: () => false }));

// Each `load()` re-imports the module graph (one launch each): slow on a cold transform cache.
vi.setConfig({ testTimeout: 60_000 });

let dir: string;
let standIn: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "keychain-mcp-"));
  standIn = path.join(dir, "stand-in");
  vi.stubEnv("AFTERMATH_TEST_KEYCHAIN", standIn);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** A fresh module instance: one app launch (its own in-memory state over the same files). */
const load = async () => {
  vi.resetModules();
  const k = await import("./keychain.js");
  k.initKeychain(path.join(dir, "data"));
  return k;
};
const lock = () => writeFileSync(path.join(standIn, "refuse"), "");
const unlock = () => rmSync(path.join(standIn, "refuse"), { force: true });

test("a server launched while the Keychain was locked never wipes the other servers' secrets", async () => {
  const first = await load();
  first.writeMcpSecrets({ "a/env/TOKEN": "aaa", "b/env/KEY": "bbb" });

  // The next launch: the Keychain is locked, so the server starts with none.
  const k = await load();
  lock();
  expect(k.readMcpSecrets()).toEqual({});
  // A save now posts only what that server knows: nothing is written while the Keychain fails,
  // and the save says so (the main tells the server: Settings shows the values are not kept).
  expect(k.writeMcpSecrets({ "c/env/NEW": "ccc" })).toBe(false);
  unlock();
  expect((await load()).readMcpSecrets()).toEqual({ "a/env/TOKEN": "aaa", "b/env/KEY": "bbb" });

  // Unlocked before the save: the file's other values are kept beside the new one, on every save.
  expect(k.writeMcpSecrets({ "c/env/NEW": "ccc" })).toBe(true);
  k.writeMcpSecrets({ "c/env/NEW": "ccc2" });
  expect((await load()).readMcpSecrets()).toEqual({ "a/env/TOKEN": "aaa", "b/env/KEY": "bbb", "c/env/NEW": "ccc2" });
});

test("a value the server overwrote and then removed stays removed", async () => {
  (await load()).writeMcpSecrets({ "a/env/TOKEN": "aaa", "b/env/KEY": "bbb" });
  const k = await load();
  lock();
  k.readMcpSecrets();
  unlock();
  k.writeMcpSecrets({ "a/env/TOKEN": "new" });
  k.writeMcpSecrets({});
  expect((await load()).readMcpSecrets()).toEqual({ "b/env/KEY": "bbb" });
});

test("once a server starts with the whole map, its saves replace the file again", async () => {
  (await load()).writeMcpSecrets({ "a/env/TOKEN": "aaa" });
  const k = await load();
  lock();
  expect(k.readMcpSecrets()).toEqual({});
  unlock();
  k.writeMcpSecrets({ "b/env/KEY": "bbb" });
  // A restarted server is told everything, so a removal it sends sticks.
  expect(k.launchSecrets().mcpSecrets).toEqual({ "a/env/TOKEN": "aaa", "b/env/KEY": "bbb" });
  k.writeMcpSecrets({ "b/env/KEY": "bbb" });
  expect((await load()).readMcpSecrets()).toEqual({ "b/env/KEY": "bbb" });
});

test("a save the Keychain refuses after a good launch reports it was not saved", async () => {
  // Follow-ups batch 4: the server started with the Keychain working; it locks before a save.
  const k = await load();
  expect(k.writeMcpSecrets({ "a/env/TOKEN": "aaa" })).toBe(true);
  lock();
  expect(k.writeMcpSecrets({ "a/env/TOKEN": "new" })).toBe(false);
  unlock();
  expect((await load()).readMcpSecrets()).toEqual({ "a/env/TOKEN": "aaa" });
});

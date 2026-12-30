import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { appFolders, DATA_DIR_NAME, DB_FILE, DEV_DATA_DIR_NAME, ELECTRON_PROFILE_DIR, PROFILE_MARKER } from "@aftermath/contracts";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

vi.mock("electron", () => ({ app: {} }));
const { adoptLegacyDevDir } = await import("./profile.js");

let home: string;
let legacy: string;
let target: string;
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.stubEnv("XDG_CONFIG_HOME", undefined);
  vi.stubEnv("XDG_DATA_HOME", undefined);
  home = mkdtempSync(join(tmpdir(), "aftermath-profile-"));
  const support = appFolders(process.platform, process.env, home, join).data;
  legacy = join(support, DATA_DIR_NAME);
  target = join(support, DEV_DATA_DIR_NAME);
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, DB_FILE), "db");
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const stays = (): void => {
  expect(adoptLegacyDevDir(home)).toBe("kept");
  expect(existsSync(join(legacy, DB_FILE))).toBe(true);
};

test("an old dev folder moves to the dev one, once", () => {
  expect(adoptLegacyDevDir(home)).toBe("moved");
  expect(existsSync(join(target, DB_FILE))).toBe(true);
  expect(existsSync(legacy)).toBe(false);
  expect(adoptLegacyDevDir(home)).toBe("none");
});

test("the installed app's folder is never moved", () => {
  writeFileSync(join(legacy, PROFILE_MARKER), "packaged");
  stays();
  expect(existsSync(target)).toBe(false);
});

test("a folder stays when the dev one exists", () => {
  mkdirSync(target);
  stays();
});

test("a folder a running app holds stays", () => {
  mkdirSync(join(legacy, ELECTRON_PROFILE_DIR));
  symlinkSync(`${hostname()}-${process.pid}`, join(legacy, ELECTRON_PROFILE_DIR, "SingletonLock"));
  stays();
  expect(existsSync(target)).toBe(false);
});

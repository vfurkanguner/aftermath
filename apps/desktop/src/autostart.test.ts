import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vite-plus/test";
import { AUTOSTART_FILE, execArg, setLinuxAutostart } from "./autostart.js";

test("the entry starts the AppImage itself and goes away with the switch", () => {
  const home = mkdtempSync(path.join(tmpdir(), "autostart-"));
  const dir = path.join(home, ".config", "autostart");
  setLinuxAutostart(true, home, { APPIMAGE: "/opt/My Apps/Aftermath.AppImage" }, "/tmp/.mount_x/aftermath");
  expect(readFileSync(path.join(dir, AUTOSTART_FILE), "utf8")).toContain('\nExec="/opt/My Apps/Aftermath.AppImage" --opened-at-login\n');
  setLinuxAutostart(false, home, {}, "/usr/bin/aftermath");
  expect(readdirSync(dir)).toEqual([]);
});

test("what a desktop entry reads specially is escaped", () => {
  expect(execArg("/a/100%")).toBe('"/a/100%%"');
  expect(execArg("/a/$b")).toBe('"/a/\\\\$b"');
});

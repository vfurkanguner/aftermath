import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { newerOwnClaude } from "./own-claude.js";

const homeWith = (version: string, target?: string): string => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "am-own-claude-")));
  const versions = join(home, ".local/share/claude/versions");
  mkdirSync(versions, { recursive: true });
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  const file = target === undefined ? join(versions, version) : join(home, target);
  writeFileSync(file, "");
  chmodSync(file, 0o755);
  symlinkSync(file, join(home, ".local/bin/claude"));
  return home;
};

test("the owner's native install is used only when newer, within the same minor line", () => {
  const home = homeWith("2.1.358");
  expect(newerOwnClaude(home, "2.1.357")).toBe(join(home, ".local/share/claude/versions/2.1.358"));
  expect(newerOwnClaude(home, "2.1.358")).toBeNull();
  expect(newerOwnClaude(home, "2.1.400")).toBeNull();
  expect(newerOwnClaude(home, "2.0.9")).toBeNull();
  expect(newerOwnClaude(home, null)).toBeNull();
});

test("a wrapper or a missing install is never picked", () => {
  expect(newerOwnClaude(homeWith("", "my-claude.sh"), "2.1.357")).toBeNull();
  expect(newerOwnClaude(mkdtempSync(join(tmpdir(), "am-own-claude-")), "2.1.357")).toBeNull();
});

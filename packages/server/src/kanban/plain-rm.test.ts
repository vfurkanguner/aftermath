import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, test } from "vite-plus/test";
import { plainRm } from "./plain-rm.js";

/*
 * The server runs in an Electron utilityProcess, where `fs` reads `.asar` files as folders. A card
 * worktree's own `node_modules/.pnpm` holds Electron's package, and in it `default_app.asar`:
 * Electron's `fs.rm` could not remove that folder (ENOTEMPTY), so the worktree's dependency sync
 * failed every time. The Electron case runs `plainRm` in Electron itself (as Node: its Node strips
 * the module's types), against a copy of Electron's own `default_app.asar`.
 */

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../../../../apps/desktop/package.json");

/** Whether the desktop app has the `electron` package at all (skipped only when it has not). */
const electronInstalled = (() => {
  try {
    createRequire(desktop).resolve("electron/package.json");
    return true;
  } catch {
    return false;
  }
})();

/**
 * The Electron binary and its `default_app.asar`. Called only when the package is installed: a
 * missing binary or asar then fails the test (never a silent skip of the regression test).
 */
const electron = () => {
  const binary = createRequire(desktop)("electron") as unknown;
  if (typeof binary !== "string" || !existsSync(binary)) throw new Error(`the electron package has no binary (${String(binary)})`);
  const asar = join(dirname(binary), "../Resources/default_app.asar");
  if (!existsSync(asar)) throw new Error(`Electron has no default_app.asar at ${asar}`);
  return { binary, asar };
};

const scratch = mkdtempSync(join(tmpdir(), "plain-rm-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A leftover `.pnpm` like a sandboxed install's: Electron's package with its asar, and a plain file. */
const leftover = (name: string, asar: string | null) => {
  const pnpm = join(scratch, name, "node_modules", ".pnpm");
  const resources = join(pnpm, "electron@45.5.0", "node_modules", "electron", "dist", "Electron.app", "Contents", "Resources");
  mkdirSync(resources, { recursive: true });
  if (asar !== null) copyFileSync(asar, join(resources, "default_app.asar"));
  writeFileSync(join(pnpm, "lock.yaml"), "lockfileVersion: '9.0'\n");
  return pnpm;
};

describe("plainRm", () => {
  test("removes a folder recursively; nothing there is fine", async () => {
    const pnpm = leftover("node", null);
    await plainRm(pnpm);
    expect(existsSync(pnpm)).toBe(false);
    await expect(plainRm(pnpm)).resolves.toBeUndefined();
  });

  test.skipIf(!electronInstalled)("in Electron, removes a folder holding an .asar file (Electron's own package)", () => {
    const { binary, asar } = electron();
    const pnpm = leftover("electron", asar);
    const script = [
      `const { plainRm } = await import(${JSON.stringify(pathToFileURL(join(here, "plain-rm.ts")).href)});`,
      `try { await plainRm(${JSON.stringify(pnpm)}); console.log("removed"); }`,
      `catch (e) { console.log("failed " + e.code); }`,
    ].join("\n");
    const out = execFileSync(binary, ["--input-type=module", "-e", script], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(out.trim().split("\n").at(-1)).toBe("removed");
    expect(existsSync(pnpm)).toBe(false);
  });
});

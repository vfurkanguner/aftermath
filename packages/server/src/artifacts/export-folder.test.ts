import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expect, it } from "vite-plus/test";
import { exportFolder } from "./export-folder.js";

it("each export has a folder of its own, and yesterday's go", async () => {
  const root = mkdtempSync(join(tmpdir(), "export-folder-test-"));
  try {
    const bytes = Buffer.from("x");
    const old = dirname((await exportFolder([{ name: "Cart.png", bytes }], root))[0]!);
    const fresh = dirname((await exportFolder([{ name: "Cart.png", bytes }], root))[0]!);
    expect(readFileSync(join(old, "Cart.png"), "utf8")).toBe("x");
    const yesterday = new Date(Date.now() - 25 * 60 * 60_000);
    utimesSync(old, yesterday, yesterday);
    await exportFolder([], root);
    expect([existsSync(old), existsSync(fresh), readdirSync(root).length]).toEqual([false, true, 2]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("a name the disk takes for another's gets a number", async () => {
  const root = mkdtempSync(join(tmpdir(), "export-folder-test-"));
  try {
    const paths = await exportFolder(["one", "two"].map((text) => ({ name: "Cart.png", bytes: Buffer.from(text) })), root);
    expect(paths.map((p) => [basename(p), readFileSync(p, "utf8")])).toEqual([["Cart.png", "one"], ["Cart 2.png", "two"]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

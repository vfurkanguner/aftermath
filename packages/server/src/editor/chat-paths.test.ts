import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { inspectChatPath, knownCommands, openArgsFor, runsByName, type PathScopeDirs, unchangedSince } from "./chat-paths.js";

/*
 * Chat paths (inline code an agent wrote): found on disk from the chat's checkout or the owner's
 * home; anything that could run is only ever shown in Finder, symlinks included.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const fixture = () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "chat-paths-")));
  dirs.push(base);
  const root = join(base, "repo");
  const home = join(base, "home");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".aftermath", "worktrees", "w"), { recursive: true });
  mkdirSync(join(home, "Desktop", "Tool.app", "Contents"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]));
  writeFileSync(join(root, ".aftermath", "worktrees", "w", "x.ts"), "x\n");
  writeFileSync(join(home, "Desktop", "build.zip"), "zip");
  writeFileSync(join(home, "Desktop", "notes.txt"), "hi\n");
  writeFileSync(join(home, "Desktop", "install.sh"), "echo hi\n");
  writeFileSync(join(home, "Desktop", "plain"), "#!/bin/sh\necho hi\n");
  chmodSync(join(home, "Desktop", "plain"), 0o755);
  symlinkSync(join(home, "Desktop", "Tool.app"), join(home, "Desktop", "harmless-folder"));
  symlinkSync(join(home, "Desktop", "install.sh"), join(home, "Desktop", "readme.txt"));
  const scope: PathScopeDirs = { cwd: root, checkout: { root, excludeAftermath: true }, home };
  return { root, home, scope };
};

describe("inspectChatPath", () => {
  test("a relative path is read from the checkout; a text file in it opens in the Editor", async () => {
    const f = fixture();
    expect(await inspectChatPath("src/a.ts", f.scope)).toMatchObject({ kind: "file", openable: true, editorPath: "src/a.ts" });
    expect(await inspectChatPath("./src", f.scope)).toMatchObject({ kind: "dir", openable: true, editorPath: null });
  });

  test("absolute and ~/ paths; a binary file or one outside the checkout gets no Editor", async () => {
    const f = fixture();
    expect(await inspectChatPath("~/Desktop/build.zip", f.scope)).toMatchObject({ kind: "file", openable: true, editorPath: null });
    expect(await inspectChatPath(join(f.home, "Desktop", "notes.txt"), f.scope)).toMatchObject({ openable: true, editorPath: null });
    expect(await inspectChatPath("logo.png", f.scope)).toMatchObject({ kind: "file", editorPath: null });
    expect(await inspectChatPath(join(f.root, "src", "a.ts"), f.scope)).toMatchObject({ editorPath: "src/a.ts" });
  });

  test("a card worktree's file is not opened in the project root's Editor", async () => {
    const f = fixture();
    expect(await inspectChatPath(".aftermath/worktrees/w/x.ts", f.scope)).toMatchObject({ kind: "file", editorPath: null });
  });

  test("a path that does not exist, or text that is not a path, is nothing", async () => {
    const f = fixture();
    expect(await inspectChatPath("src/missing.ts", f.scope)).toBeNull();
    expect(await inspectChatPath("npm run build", f.scope)).toBeNull();
    expect(await inspectChatPath("https://example.com/a", f.scope)).toBeNull();
    expect(await inspectChatPath("src/*.ts", f.scope)).toBeNull();
  });

  test("apps, scripts and executables are never openable, through a symlink either", async () => {
    const f = fixture();
    expect(await inspectChatPath("~/Desktop/Tool.app", f.scope)).toMatchObject({ kind: "dir", openable: false });
    expect(await inspectChatPath("~/Desktop/install.sh", f.scope)).toMatchObject({ openable: false });
    expect(await inspectChatPath("~/Desktop/plain", f.scope)).toMatchObject({ openable: false });
    // Innocent names, pointing at an app and a script.
    expect(await inspectChatPath("~/Desktop/harmless-folder", f.scope)).toMatchObject({ openable: false });
    expect(await inspectChatPath("~/Desktop/readme.txt", f.scope)).toMatchObject({ openable: false });
  });

  test("a bundle folder with no .app name, and a Finder alias file, are never openable", async () => {
    const f = fixture();
    const bundle = join(f.home, "Desktop", "Plain Folder");
    mkdirSync(join(bundle, "Contents"), { recursive: true });
    writeFileSync(join(bundle, "Contents", "Info.plist"), "<plist/>");
    expect(await inspectChatPath("~/Desktop/Plain Folder", f.scope)).toMatchObject({ kind: "dir", openable: false });
    writeFileSync(join(f.home, "Desktop", "notes alias"), Buffer.concat([Buffer.from("book\0\0\0\0mark", "latin1"), Buffer.alloc(64)]));
    expect(await inspectChatPath("~/Desktop/notes alias", f.scope)).toMatchObject({ kind: "file", openable: false });
    // A file that merely starts with "book" is fine.
    writeFileSync(join(f.home, "Desktop", "bookmarks.txt"), "bookmarks\n");
    expect(await inspectChatPath("~/Desktop/bookmarks.txt", f.scope)).toMatchObject({ openable: true });
  });
});

describe("unchangedSince", () => {
  test("the inspected file is unchanged; swapped for another file or a symlink, it is not", async () => {
    const f = fixture();
    const path = join(f.home, "Desktop", "notes.txt");
    const facts = (await inspectChatPath(path, f.scope))!;
    expect(await unchangedSince(facts)).toBe(true);
    rmSync(path);
    writeFileSync(join(f.home, "Desktop", "other.txt"), "x\n");
    writeFileSync(path, "new\n");
    expect(await unchangedSince(facts)).toBe(false);
    rmSync(path);
    symlinkSync(join(f.home, "Desktop", "Tool.app"), path);
    expect(await unchangedSince(facts)).toBe(false);
    rmSync(path);
    expect(await unchangedSince(facts)).toBe(false);
  });
});

describe("openArgsFor", () => {
  test("open uses the checked real path; an app is only revealed", async () => {
    const f = fixture();
    const zip = await inspectChatPath("~/Desktop/build.zip", f.scope);
    expect(openArgsFor(zip, "open")).toEqual([join(f.home, "Desktop", "build.zip")]);
    expect(openArgsFor(zip, "reveal")).toEqual(["-R", join(f.home, "Desktop", "build.zip")]);
    const app = await inspectChatPath("~/Desktop/harmless-folder", f.scope);
    expect(openArgsFor(app, "open")).toBeNull();
    expect(openArgsFor(app, "reveal")).toEqual(["-R", join(f.home, "Desktop", "harmless-folder")]);
    expect(openArgsFor(null, "reveal")).toBeNull();
  });
});

describe("runsByName", () => {
  test.each(["/A/Aftermath.app", "/A/Aftermath.app/", "x.command", "x.SH", "x.pkg", "x.terminal", "x.workflow", "x.tool", "x.webloc", "page.html", "x.HTM", "logo.svg", "srv.afploc", "srv.smbloc", "srv.ftploc", "srv.nfsloc", "Installer.dmg"])("%s runs", (p) => {
    expect(runsByName(p)).toBe(true);
  });
  test.each(["a.ts", "build.zip", "notes.txt", "folder", ".app"])("%s does not", (p) => {
    expect(runsByName(p)).toBe(false);
  });
});

describe("knownCommands", () => {
  test("a name is known when an executable of that name is on the PATH dirs", async () => {
    const f = fixture();
    const bin = join(f.home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "xattr"), "");
    chmodSync(join(bin, "xattr"), 0o755);
    writeFileSync(join(bin, "notexec"), "");
    const known = await knownCommands(["xattr", "notexec", "nope", "../bin/xattr", "~/bin/xattr", "~/bin/notexec"], [bin], f.home);
    expect(known).toEqual(["xattr", "~/bin/xattr"]);
  });

  test("only the exact spelling counts: capitalised prose is not a command on a case-insensitive volume", async () => {
    const f = fixture();
    const bin = join(f.home, "bin");
    mkdirSync(bin);
    for (const name of ["make", "open"]) {
      writeFileSync(join(bin, name), "");
      chmodSync(join(bin, name), 0o755);
    }
    expect(await knownCommands(["Make", "Open", "MAKE", "~/bin/Make", "make", "~/bin/open"], [bin], f.home)).toEqual(["make", "~/bin/open"]);
  });
});

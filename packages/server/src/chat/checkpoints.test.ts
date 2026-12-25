import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { afterEach, beforeEach, expect } from "vite-plus/test";
import { gitTest as test } from "../test-support/git-test.js";
import { type Checkpoints, makeCheckpoints } from "./checkpoints.js";

/** A turn's changes and their undo, on real repositories. */

let base = "";
let repo = "";
let marks: Checkpoints;
const T = "thread-1";

const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo }).toString();
const at = (path: string) => join(repo, path);
const write = (path: string, text: string) => {
  mkdirSync(join(at(path), ".."), { recursive: true });
  writeFileSync(at(path), text);
};
const read = (path: string) => readFileSync(at(path), "utf8");
const folder = () => ({ root: repo, cwd: repo });
const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(e);

/** One turn that does `work`; its changes event. */
const turn = async (turnId: string, work: () => void, named: string[] = []) => {
  await run(marks.begin({ threadId: T, turnId, folder: folder(), keep: true }));
  work();
  const changes = await run(marks.end({ turnId, named: new Set(named) }));
  await run(marks.leave(T, turnId));
  return changes;
};
const undo = async (turnId: string) => {
  const exit = await Effect.runPromiseExit(marks.undo({ threadId: T, turnId, folder: folder() }));
  if (Exit.isSuccess(exit)) return exit.value;
  const reason = exit.cause.reasons[0];
  if (reason?._tag !== "Fail") throw new Error("defect");
  return { reason: reason.error.reason, file: reason.error.file };
};

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-marks-")));
  repo = join(base, "repo");
  mkdirSync(repo);
  marks = makeCheckpoints(join(base, "store"), () => Effect.void);
  git("init", "-q", "-b", "main");
  write("a.txt", "one\ntwo\n");
  write("src/b.txt", "b\n");
  write("gone.txt", "bye\n");
  write(".gitignore", "ignored.log\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

test("lists what a turn changed and puts it back, the owner's own work and git state untouched", async () => {
  // The owner's work before the turn: staged, unstaged and untracked.
  write("staged.txt", "staged\n");
  git("add", "staged.txt");
  write("src/b.txt", "owner\n");
  write("notes.txt", "mine\n");
  const status = git("status", "--porcelain=v1");
  const objects = git("count-objects");
  const changes = await turn("t1", () => {
    write("a.txt", "one\n2\nthree\n");
    write("src/b.txt", "agent\n");
    write("notes.txt", "agent\n");
    write("new/deep/c.txt", "c\n");
    rmSync(at("gone.txt"));
    write("ignored.log", "x");
  });
  expect(changes).toEqual({
    type: "turn-changes",
    undo: true,
    files: [
      { path: "a.txt", status: "modified", additions: 2, deletions: 1 },
      { path: "gone.txt", status: "deleted", additions: 0, deletions: 1 },
      { path: "new/deep/c.txt", status: "added", additions: 1, deletions: 0 },
      { path: "notes.txt", status: "modified", additions: 1, deletions: 1 },
      { path: "src/b.txt", status: "modified", additions: 1, deletions: 1 },
    ],
  });
  expect(await undo("t1")).toBe(5);
  expect(read("a.txt")).toBe("one\ntwo\n");
  expect(read("src/b.txt")).toBe("owner\n");
  expect(read("notes.txt")).toBe("mine\n");
  expect(read("gone.txt")).toBe("bye\n");
  expect(existsSync(at("new"))).toBe(false);
  expect(read("ignored.log")).toBe("x");
  expect(git("status", "--porcelain=v1")).toBe(status);
  expect(git("count-objects")).toBe(objects);
  // Once.
  expect(await undo("t1")).toMatchObject({ reason: "gone" });
});

test("a turn that changed nothing has no event and keeps nothing", async () => {
  expect(await turn("t1", () => undefined)).toBeNull();
  expect(existsSync(join(base, "store", T, "t1"))).toBe(false);
});

test("refuses, changing nothing, when a file changed since", async () => {
  await turn("t1", () => {
    write("a.txt", "agent\n");
    write("new.txt", "agent\n");
  });
  write("new.txt", "owner\n");
  expect(await undo("t1")).toEqual({ reason: "changed", file: "new.txt" });
  expect(read("a.txt")).toBe("agent\n");
  expect(read("new.txt")).toBe("owner\n");
});

test("work in other files since does not stop it, and stays", async () => {
  await turn("t1", () => write("a.txt", "agent\n"));
  write("src/b.txt", "owner\n");
  expect(await undo("t1")).toBe(1);
  expect(read("a.txt")).toBe("one\ntwo\n");
  expect(read("src/b.txt")).toBe("owner\n");
});

test("later turns are undone first; the earlier one can follow", async () => {
  await turn("t1", () => write("a.txt", "first\n"));
  await turn("t2", () => write("a.txt", "second\n"));
  expect(await undo("t1")).toMatchObject({ reason: "changed" });
  expect(await undo("t2")).toBe(1);
  expect(read("a.txt")).toBe("first\n");
  expect(await undo("t1")).toBe(1);
  expect(read("a.txt")).toBe("one\ntwo\n");
});

test("a commit in the turn or since leaves no undo", async () => {
  const during = await turn("t1", () => {
    write("a.txt", "agent\n");
    git("commit", "-qam", "agent");
  });
  expect(during).toMatchObject({ undo: false, files: [{ path: "a.txt" }] });
  expect(await undo("t1")).toMatchObject({ reason: "gone" });
  await turn("t2", () => write("a.txt", "again\n"));
  git("commit", "-qam", "owner");
  expect(await undo("t2")).toEqual({ reason: "moved", file: undefined });
  expect(read("a.txt")).toBe("again\n");
});

test("turns that shared the folder list only the files they named, with no undo", async () => {
  await run(marks.begin({ threadId: T, turnId: "t1", folder: folder(), keep: true }));
  await run(marks.begin({ threadId: "thread-2", turnId: "t2", folder: folder(), keep: true }));
  write("a.txt", "one's\n");
  write("src/b.txt", "two's\n");
  const one = await run(marks.end({ turnId: "t1", named: new Set(["a.txt"]) }));
  await run(marks.leave(T, "t1"));
  const two = await run(marks.end({ turnId: "t2", named: new Set() }));
  await run(marks.leave("thread-2", "t2"));
  expect(one).toMatchObject({ undo: false, files: [{ path: "a.txt" }] });
  expect(two).toBeNull();
});

test("refuses while a turn runs in the folder", async () => {
  await turn("t1", () => write("a.txt", "agent\n"));
  await run(marks.begin({ threadId: "thread-2", turnId: "t2", folder: folder(), keep: false }));
  expect(await undo("t1")).toMatchObject({ reason: "busy" });
  await run(marks.leave("thread-2", "t2"));
  expect(await undo("t1")).toBe(1);
});

test("links, modes and a file that became a folder come back as they were", async () => {
  symlinkSync("a.txt", at("link"));
  write("run.sh", "#!/bin/sh\n");
  chmodSync(at("run.sh"), 0o755);
  git("add", ".");
  git("commit", "-qm", "more");
  await turn("t1", () => {
    rmSync(at("link"));
    write("link", "a file\n");
    chmodSync(at("run.sh"), 0o644);
    rmSync(at("gone.txt"));
    write("gone.txt/inside.txt", "x\n");
  });
  expect(await undo("t1")).toBe(4);
  expect(lstatSync(at("link")).isSymbolicLink()).toBe(true);
  expect(statSync(at("run.sh")).mode & 0o111).not.toBe(0);
  expect(read("gone.txt")).toBe("bye\n");
});

test("never writes through a folder that became a link", async () => {
  const outside = join(base, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "b.txt"), "agent\n");
  await turn("t1", () => write("src/b.txt", "agent\n"));
  rmSync(at("src"), { recursive: true });
  symlinkSync(outside, at("src"));
  expect(await undo("t1")).toMatchObject({ reason: "changed" });
  expect(readFileSync(join(outside, "b.txt"), "utf8")).toBe("agent\n");
});

test("line endings the repository rewrites come back as they were on disk", async () => {
  write(".gitattributes", "*.txt text eol=crlf\n");
  git("add", ".");
  git("commit", "-qm", "crlf");
  rmSync(at("a.txt"));
  git("checkout", "--", "a.txt");
  expect(read("a.txt")).toBe("one\r\ntwo\r\n");
  await turn("t1", () => write("a.txt", "one\r\nchanged\r\n"));
  expect(await undo("t1")).toBe(1);
  expect(read("a.txt")).toBe("one\r\ntwo\r\n");
});

test("a file behind a filter is listed but cannot be undone", async () => {
  write(".gitattributes", "*.bin filter=lfs\n");
  write("x.bin", "pointer\n");
  git("add", ".");
  git("commit", "-qm", "lfs");
  expect(await turn("t1", () => write("x.bin", "new\n"))).toMatchObject({ undo: false, files: [{ path: "x.bin" }] });
});

test("a folder that is no repository, or has no commit, has no checkpoint", async () => {
  rmSync(at(".git"), { recursive: true });
  expect(await turn("t1", () => write("a.txt", "x\n"))).toBeNull();
  git("init", "-q");
  expect(await turn("t2", () => write("a.txt", "y\n"))).toBeNull();
});

test("a file that was ignored before the turn is never the turn's to remove", async () => {
  write(".gitignore", ".env\nbuild/\n");
  git("commit", "-qam", "ignore");
  write(".env", "SECRET=1\n");
  write("build/out.js", "x\n");
  const changes = await turn("t1", () => write(".gitignore", "\n"));
  expect(changes).toMatchObject({ undo: false, files: [{ path: ".gitignore" }] });
  expect(changes?.files).toHaveLength(1);
  expect(await undo("t1")).toMatchObject({ reason: "gone" });
  expect(read(".env")).toBe("SECRET=1\n");
  expect(read("build/out.js")).toBe("x\n");
});

test("a file the turn made ignored is not a deleted one", async () => {
  write("notes.txt", "mine\n");
  const changes = await turn("t1", () => write(".gitignore", "ignored.log\nnotes.txt\n"));
  expect(changes).toMatchObject({ undo: false, files: [{ path: ".gitignore" }] });
  write("notes.txt", "mine, later\n");
  expect(await undo("t1")).toMatchObject({ reason: "gone" });
  expect(read("notes.txt")).toBe("mine, later\n");
});

test("a file that shrinks into the size limit was not made by the turn", async () => {
  write("big.txt", "x".repeat(1024 * 1024 + 1));
  const changes = await turn("t1", () => {
    write("big.txt", "small\n");
    write("a.txt", "agent\n");
  });
  expect(changes).toMatchObject({ undo: false, files: [{ path: "a.txt" }] });
  expect(read("big.txt")).toBe("small\n");
});

test("past the cap, a file that takes a deleted one's place is not the turn's", async () => {
  for (let i = 0; i < 2_001; i += 1) write(`many/${String(i).padStart(4, "0")}.txt`, "x\n");
  const changes = await turn("t1", () => rmSync(at("many/0000.txt")));
  expect(changes).toMatchObject({ undo: false, files: [{ path: "many/0000.txt", status: "deleted" }] });
  expect(existsSync(at("many/2000.txt"))).toBe(true);
});

test("a file the turn moved out of the ignored ones keeps its only copy", async () => {
  write(".gitignore", ".env\ndata/\n");
  git("commit", "-qam", "ignore");
  write(".env", "SECRET=1\n");
  write("data/a.csv", "rows\n");
  expect(await turn("t1", () => renameSync(at(".env"), at("env.txt")))).toMatchObject({ undo: false, files: [{ path: "env.txt", status: "added" }] });
  expect(await turn("t2", () => renameSync(at("data/a.csv"), at("a.csv")))).toMatchObject({ undo: false, files: [{ path: "a.csv", status: "added" }] });
  expect(await undo("t2")).toMatchObject({ reason: "gone" });
  expect(read("env.txt")).toBe("SECRET=1\n");
  expect(read("a.csv")).toBe("rows\n");
});

test("a file made again since is not written over, though too large to be in the tree", async () => {
  write("data.txt", "old\n");
  await turn("t1", () => rmSync(at("data.txt")));
  const again = "y".repeat(2 * 1024 * 1024);
  write("data.txt", again);
  expect(await undo("t1")).toEqual({ reason: "changed", file: "data.txt" });
  expect(read("data.txt")).toBe(again);
});

test("thousands of ignored files beside the sources keep the card and its undo", async () => {
  write(".gitignore", "*.o\n");
  git("commit", "-qam", "ignore");
  for (let i = 0; i < 3_000; i += 1) write(`src/some-longer-name-for-an-object-file-${i}.o`, "");
  expect(await turn("t1", () => write("a.txt", "agent\n"))).toMatchObject({ undo: true });
  expect(await undo("t1")).toBe(1);
  expect(read("a.txt")).toBe("one\ntwo\n");
});

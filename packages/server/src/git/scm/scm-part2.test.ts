import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hunkSelection, parsePatch, type ScmRefused } from "@aftermath/contracts";
import { Effect, Exit } from "effect";
import { afterAll, beforeAll, expect } from "vite-plus/test";
import { gitTest as test } from "../../test-support/git-test.js";
import { parseChecks, parsePrView } from "../gh.js";
import { layoutLanes } from "./graph-lanes.js";
import * as Pr from "./pr.js";
import * as Scm from "./scm-service.js";

/** Git panel part 2 (S4–S8) against real temp repositories; `gh` is a stand-in script. */

let dir = "";
let bare = "";
let n = 0;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" })
    .toString()
    .trim();

const run = <A>(e: Effect.Effect<A, ScmRefused>) => Effect.runPromise(e);
const refusal = async (e: Effect.Effect<unknown, ScmRefused>) => {
  const exit = await Effect.runPromiseExit(e);
  if (Exit.isSuccess(exit)) throw new Error("expected a refusal");
  return JSON.stringify(exit.cause);
};

const project = () => {
  n += 1;
  const path = join(dir, `p${n}`);
  git(dir, "clone", "-q", bare, path);
  git(path, "config", "user.name", "Owner");
  git(path, "config", "user.email", "o@o");
  git(path, "config", "commit.gpgsign", "false");
  return { path, repo: { projectId: "p", dir: path, isProject: true, testAllowFileProtocol: true } satisfies Scm.ScmRepo };
};

const TEN = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-scm2-")));
  process.env.AFTERMATH_TEST_SCM_TRASH_DIR = join(dir, "Trash");
  bare = join(dir, "remote.git");
  git(dir, "init", "-q", "--bare", "-b", "main", bare);
  const seed = join(dir, "seed");
  git(dir, "clone", "-q", bare, seed);
  git(seed, "checkout", "-q", "-b", "main");
  writeFileSync(join(seed, "a.txt"), `${TEN}\n`);
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "push", "-q", "origin", "main");
});
afterAll(() => {
  delete process.env.AFTERMATH_TEST_SCM_TRASH_DIR;
  delete process.env.AFTERMATH_TEST_GH_BIN;
  rmSync(dir, { recursive: true, force: true });
});

/** Two hunks: line 2 changed, line 19 changed. */
const twoHunks = (path: string) =>
  writeFileSync(join(path, "a.txt"), `${TEN.replace("line 2\n", "line two\n").replace("line 19\n", "line nineteen\n")}\n`);

test("S4: stage one hunk of two, then unstage it; a stale hash is refused", async () => {
  const { path, repo } = project();
  twoHunks(path);
  const status = await run(Scm.readStatus(repo));
  const { file, patchHash } = await run(Scm.fileDiffWithHash(repo, status.entries[0], "a.txt", "unstaged"));
  const parsed = parsePatch(file.patch ?? "");
  expect(parsed?.hunks).toHaveLength(2);
  const first = hunkSelection(parsed!, 0);
  await run(Scm.applySelection(repo, status.entries, { path: "a.txt", side: "unstaged", patchHash, action: "stage", selection: first }));
  expect(git(path, "diff", "--cached", "--unified=0", "--no-color")).toContain("+line two");
  expect(git(path, "diff", "--cached", "--no-color")).not.toContain("nineteen");
  expect(git(path, "diff", "--no-color")).toContain("+line nineteen");

  // The rendered diff changed since (only one hunk left unstaged): the old hash is refused.
  const after = await run(Scm.readStatus(repo));
  expect(await refusal(Scm.applySelection(repo, after.entries, { path: "a.txt", side: "unstaged", patchHash, action: "stage", selection: first }))).toContain(
    "changed on disk",
  );

  const staged = await run(Scm.fileDiffWithHash(repo, after.entries[0], "a.txt", "staged"));
  const sel = hunkSelection(parsePatch(staged.file.patch ?? "")!, 0);
  await run(Scm.applySelection(repo, after.entries, { path: "a.txt", side: "staged", patchHash: staged.patchHash, action: "unstage", selection: sel }));
  expect(git(path, "diff", "--cached", "--name-only")).toBe("");
});

test("S4: discard lines snapshots first; Undo brings the bytes back", async () => {
  const { path, repo } = project();
  twoHunks(path);
  const before = readFileSync(join(path, "a.txt"), "utf8");
  const status = await run(Scm.readStatus(repo));
  const { file, patchHash } = await run(Scm.fileDiffWithHash(repo, status.entries[0], "a.txt", "unstaged"));
  const sel = hunkSelection(parsePatch(file.patch ?? "")!, 1);
  let recorded: ReadonlyArray<Scm.DiscardedFile> = [];
  await run(
    Scm.applySelection(repo, status.entries, { path: "a.txt", side: "unstaged", patchHash, action: "discard", selection: sel }, (files) =>
      Effect.sync(() => {
        recorded = files;
      }),
    ),
  );
  const now = readFileSync(join(path, "a.txt"), "utf8");
  expect(now).toContain("line two");
  expect(now).not.toContain("nineteen");
  expect(recorded).toHaveLength(1);
  await run(Scm.undoDiscard(repo, recorded));
  expect(readFileSync(join(path, "a.txt"), "utf8")).toBe(before);
});

test("S4: refusals — wrong side, unmerged, whole-file only", async () => {
  const { path, repo } = project();
  twoHunks(path);
  const status = await run(Scm.readStatus(repo));
  const { patchHash } = await run(Scm.fileDiffWithHash(repo, status.entries[0], "a.txt", "unstaged"));
  expect(
    await refusal(Scm.applySelection(repo, status.entries, { path: "a.txt", side: "unstaged", patchHash, action: "unstage", selection: { old: [2], new: [] } })),
  ).toContain("staged diff");
  expect(
    await refusal(Scm.applySelection(repo, status.entries, { path: "a.txt", side: "unstaged", patchHash, action: "stage", selection: { old: [], new: [] } })),
  ).toContain("Select some changed lines");
  writeFileSync(join(path, "new.txt"), "x\ny\n");
  const s2 = await run(Scm.readStatus(repo));
  const nu = await run(Scm.fileDiffWithHash(repo, s2.entries.find((e) => e.path === "new.txt"), "new.txt", "unstaged"));
  expect(
    await refusal(Scm.applySelection(repo, s2.entries, { path: "new.txt", side: "unstaged", patchHash: nu.patchHash, action: "discard", selection: { old: [], new: [1] } })),
  ).toContain("whole file");
  // Partial stage of a new file works.
  await run(Scm.applySelection(repo, s2.entries, { path: "new.txt", side: "unstaged", patchHash: nu.patchHash, action: "stage", selection: { old: [], new: [2] } }));
  expect(git(path, "show", ":new.txt")).toBe("y");
});

test("S6: the draft input is the staged diff, binaries left out, capped at whole files", async () => {
  const { path, repo } = project();
  expect(await refusal(Scm.stagedForDraft(repo, 50_000))).toContain("Stage some changes first");
  writeFileSync(join(path, "a.txt"), "changed\n");
  writeFileSync(join(path, "img.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
  writeFileSync(join(path, "unstaged.txt"), "not staged\n");
  git(path, "add", "a.txt", "img.bin");
  const d = await run(Scm.stagedForDraft(repo, 50_000));
  expect(d.stat).toContain("a.txt");
  expect(d.patch).toContain("+changed");
  expect(d.patch).toContain("(binary file, content not shown)");
  expect(d.patch).not.toContain("unstaged.txt");
  const capped = Scm.capPatch(`diff --git a/x b/x\n${"+".repeat(100)}\ndiff --git a/y b/y\n+y\n`, 50);
  expect(capped).toContain("diff --git a/y b/y");
  expect(capped).toContain("1 more file not shown");
});

test("S7: log pages in topo order with lanes; commit detail diffs against the first parent", async () => {
  const { path, repo } = project();
  git(path, "checkout", "-q", "-b", "side");
  writeFileSync(join(path, "s.txt"), "side\n");
  git(path, "add", "s.txt");
  git(path, "commit", "-q", "-m", "side work");
  git(path, "checkout", "-q", "main");
  writeFileSync(join(path, "m.txt"), "main\n");
  git(path, "add", "m.txt");
  git(path, "commit", "-q", "-m", "main work");
  git(path, "merge", "-q", "--no-ff", "-m", "merge side", "side");
  const entries = await run(Scm.logEntries(repo, 50));
  expect(entries.map((e) => e.subject)).toEqual(["merge side", "side work", "main work", "init"]);
  expect(entries[0]?.parents).toHaveLength(2);
  expect(entries[0]?.refs).toContain("main");
  const lanes = layoutLanes(entries);
  expect(Math.max(...lanes.map((l) => l.width))).toBe(2);

  const merge = await run(Scm.commitDetail(repo, entries[0]?.sha ?? ""));
  expect(merge.message).toBe("merge side");
  expect(merge.files.map((f) => f.path)).toEqual(["s.txt"]);
  const root = await run(Scm.commitDetail(repo, entries[3]?.sha ?? ""));
  expect(root.parents).toEqual([]);
  expect(root.files.map((f) => [f.path, f.status])).toEqual([["a.txt", "added"]]);
  expect(await refusal(Scm.commitDetail(repo, "not a sha"))).toContain("Not a commit");
});

const conflicted = () => {
  const p = project();
  git(p.path, "checkout", "-q", "-b", "theirs");
  writeFileSync(join(p.path, "a.txt"), "theirs\n");
  git(p.path, "commit", "-q", "-am", "theirs");
  git(p.path, "checkout", "-q", "main");
  writeFileSync(join(p.path, "a.txt"), "ours\n");
  git(p.path, "commit", "-q", "-am", "ours");
  try {
    git(p.path, "merge", "theirs");
  } catch {
    // The conflict.
  }
  return p;
};

test("S8: a merge conflict lists, shows its sides and resolves with theirs (undoable)", async () => {
  const { path, repo } = conflicted();
  const status = await run(Scm.readStatus(repo));
  const state = await run(Scm.conflictState(repo, status.entries));
  expect(state.operation).toBe("merge");
  expect(state.otherLabel).toBe("Merge branch 'theirs'");
  expect(state.files.map((f) => f.path)).toEqual(["a.txt"]);
  const sides = await run(Scm.conflictSides(repo, status.entries, "a.txt"));
  expect(sides.ours).toBe("ours\n");
  expect(sides.theirs).toBe("theirs\n");
  expect(sides.working).toContain("<<<<<<<");
  let recorded: ReadonlyArray<Scm.DiscardedFile> = [];
  await run(Scm.resolveConflict(repo, status.entries, "a.txt", { kind: "theirs" }, (f) => Effect.sync(() => void (recorded = f))));
  expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("theirs\n");
  expect(git(path, "ls-files", "-u")).toBe("");
  await run(Scm.undoDiscard(repo, recorded));
  expect(readFileSync(join(path, "a.txt"), "utf8")).toContain("<<<<<<<");
});

test("S8: content with markers is refused; edited content resolves", async () => {
  const { path, repo } = conflicted();
  const status = await run(Scm.readStatus(repo));
  expect(await refusal(Scm.resolveConflict(repo, status.entries, "a.txt", { kind: "content", content: "<<<<<<< HEAD\nx\n" }))).toContain(
    "Conflict markers remain",
  );
  await run(Scm.resolveConflict(repo, status.entries, "a.txt", { kind: "content", content: "both\n" }));
  expect(git(path, "show", ":a.txt")).toBe("both");
  const again = await run(Scm.readStatus(repo));
  expect(await refusal(Scm.resolveConflict(repo, again.entries, "a.txt", { kind: "ours" }))).toContain("no conflict");
});

// S5: `gh` stand-in. It answers from files next to it, so each test sets what it says.
const fakeGh = (script: string) => {
  const bin = join(dir, `gh-${(n += 1)}`);
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
  process.env.AFTERMATH_TEST_GH_BIN = bin;
};

test("S5: gh missing, signed out, no PR, and a PR with checks", async () => {
  const { path, repo } = project();
  process.env.AFTERMATH_TEST_GH_BIN = join(dir, "no-such-gh");
  expect(await run(Pr.prStatus(repo))).toMatchObject({ state: "unavailable", reason: "no-gh" });

  fakeGh(`echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4`);
  expect(await run(Pr.prStatus(repo))).toMatchObject({ state: "unavailable", reason: "no-auth" });

  fakeGh(`echo 'no pull requests found for branch "main"' >&2; exit 1`);
  expect(await run(Pr.prStatus(repo))).toMatchObject({ state: "none", branch: "main", isBase: true, pushed: true });

  fakeGh(`case "$2" in
view) echo '{"number":7,"url":"https://github.com/o/r/pull/7","state":"OPEN","title":"T","isDraft":false,"reviewDecision":"REVIEW_REQUIRED","mergeable":"MERGEABLE","mergeStateStatus":"BLOCKED","headRefOid":"abc","baseRefName":"main"}' ;;
checks) echo '[{"name":"ci","state":"IN_PROGRESS","bucket":"pending","link":"https://x","workflow":"CI"}]'; exit 8 ;;
esac`);
  const pr = await run(Pr.prStatus(repo));
  expect(pr).toMatchObject({ state: "pr", number: 7, prState: "OPEN", checks: [{ name: "ci", bucket: "pending" }] });

  // Create: refused on the base, unpublished, or ahead; the body goes on stdin.
  expect(await refusal(Pr.prCreate(repo, { title: "T", body: "B", draft: false, base: "main" }))).toContain("is the base branch");
  git(path, "checkout", "-q", "-b", "feat");
  expect(await refusal(Pr.prCreate(repo, { title: "T", body: "B", draft: false, base: "main" }))).toContain("Publish the branch first");
  writeFileSync(join(path, "f.txt"), "f\n");
  git(path, "add", "f.txt");
  git(path, "commit", "-q", "-m", "Add f");
  git(path, "push", "-q", "-u", "origin", "feat");
  const seen = join(dir, "gh-args.txt");
  fakeGh(`echo "$@" > ${seen}; cat >> ${seen}; echo https://github.com/o/r/pull/9`);
  const made = await run(Pr.prCreate(repo, { title: "Add f", body: "Body text", draft: true, base: "main" }));
  expect(made).toEqual({ url: "https://github.com/o/r/pull/9", number: 9 });
  const args = readFileSync(seen, "utf8");
  expect(args).toContain("pr create --head feat --base main --title Add f --body-file - --draft");
  expect(args).toContain("Body text");

  const draft = await run(Pr.prDraft(repo));
  expect(draft.title).toBe("Add f");
  expect(draft.base).toBe("main");
  expect(draft.body).toContain("- Add f");
});

test("gh output parsers", () => {
  expect(parsePrView('{"number":1,"state":"MERGED","isDraft":true}')).toMatchObject({ number: 1, prState: "MERGED", isDraft: true, url: "" });
  expect(parseChecks("")).toEqual([]);
  expect(parseChecks('[{"name":"a","state":"SUCCESS"}]')).toEqual([{ name: "a", bucket: "success", link: "", workflow: "" }]);
});

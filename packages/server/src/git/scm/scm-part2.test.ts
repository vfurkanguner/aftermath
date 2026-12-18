import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hunkSelection, parsePatch, type ScmRefused } from "@aftermath/contracts";
import { Effect, Exit } from "effect";
import { afterAll, beforeAll, expect } from "vite-plus/test";
import { gitTest as test } from "../../test-support/git-test.js";
import { checksFrom, GH_HINTS, parseChecks, parsePrList, parsePrView, rollupOf } from "../gh.js";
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

  // UI v3 History's branch chip: one branch's commits; an unknown name or an option is refused.
  expect((await run(Scm.logEntries(repo, 50, "side"))).map((e) => e.subject)).toEqual(["side work", "init"]);
  expect(await refusal(Scm.logEntries(repo, 50, "nope"))).toContain("no branch nope");
  expect(await refusal(Scm.logEntries(repo, 50, "--all"))).toContain("Not a branch");
  // The merge, the side work and the main work are on no remote-tracking branch yet.
  expect((await run(Scm.unpushedShas(repo, 50))).size).toBe(3);
});

test("UI v3 History: commits no remote-tracking branch holds read as not pushed", async () => {
  const { path, repo } = project();
  writeFileSync(join(path, "n.txt"), "new\n");
  git(path, "add", "n.txt");
  git(path, "commit", "-q", "-m", "local only");
  const head = git(path, "rev-parse", "HEAD").trim();
  expect([...(await run(Scm.unpushedShas(repo, 50)))]).toEqual([head]);
  expect(await run(Scm.remoteNames(repo))).toEqual(["origin"]);
  // No remote at all: nothing could be pushed anywhere, so no arrow.
  git(path, "remote", "remove", "origin");
  expect((await run(Scm.unpushedShas(repo, 50))).size).toBe(0);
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
  const stagesBefore = recorded[0]?.stages ?? [];
  expect(stagesBefore.map((s) => s.stage)).toEqual([1, 2, 3]);
  await run(Scm.undoDiscard(repo, recorded));
  expect(readFileSync(join(path, "a.txt"), "utf8")).toContain("<<<<<<<");
  // The index is a conflict again, not the resolved blob under the markers.
  expect(git(path, "ls-files", "-u", "--", "a.txt").split("\n")).toHaveLength(3);
  const reopened = await run(Scm.readStatus(repo));
  expect(reopened.entries.find((e) => e.path === "a.txt")?.kind).toBe("unmerged");
});

test("S8: an undo record with a forged stage is refused before anything changes", async () => {
  const { path, repo } = conflicted();
  const status = await run(Scm.readStatus(repo));
  let recorded: ReadonlyArray<Scm.DiscardedFile> = [];
  await run(Scm.resolveConflict(repo, status.entries, "a.txt", { kind: "ours" }, (f) => Effect.sync(() => void (recorded = f))));
  const forged = recorded.map((f) => ({ ...f, stages: [{ mode: "100644", sha: "HEAD\n0 x", stage: 2 as const }] }));
  expect(await refusal(Scm.undoDiscard(repo, forged))).toContain("not valid");
  expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("ours\n");
});

test("S8: undoing a resolve after the merge was aborted is refused; the index gets no conflict stages", async () => {
  const { path, repo } = conflicted();
  const status = await run(Scm.readStatus(repo));
  let recorded: ReadonlyArray<Scm.DiscardedFile> = [];
  await run(Scm.resolveConflict(repo, status.entries, "a.txt", { kind: "ours" }, (f) => Effect.sync(() => void (recorded = f))));
  // The owner aborts the merge in a terminal: a.txt still equals the resolve's result.
  git(path, "merge", "--abort");
  expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("ours\n");
  expect(await refusal(Scm.undoDiscard(repo, recorded))).toContain("no longer in progress");
  expect(git(path, "ls-files", "-u")).toBe("");
  expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("ours\n");
});

test("S8: content for a conflicted link is refused; its target outside is untouched", async () => {
  const p = project();
  const outside = join(dir, `outside-${n}.txt`);
  writeFileSync(outside, "outside\n");
  git(p.path, "checkout", "-q", "-b", "theirs");
  symlinkSync(outside, join(p.path, "link"));
  git(p.path, "add", "link");
  git(p.path, "commit", "-q", "-m", "theirs link");
  git(p.path, "checkout", "-q", "main");
  symlinkSync("elsewhere", join(p.path, "link"));
  git(p.path, "add", "link");
  git(p.path, "commit", "-q", "-m", "ours link");
  try {
    git(p.path, "merge", "theirs");
  } catch {
    // The conflict.
  }
  // Leave the link pointing outside, as an agent in a card worktree could.
  rmSync(join(p.path, "link"), { force: true });
  symlinkSync(outside, join(p.path, "link"));
  const status = await run(Scm.readStatus(p.repo));
  expect(status.entries.find((e) => e.path === "link")?.kind).toBe("unmerged");
  expect(await refusal(Scm.resolveConflict(p.repo, status.entries, "link", { kind: "content", content: "pwned\n" }))).toContain("is a link");
  expect(readFileSync(outside, "utf8")).toBe("outside\n");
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

  // A failing checks fetch (exit 1, not a list) is "unavailable", not "No checks".
  fakeGh(`case "$2" in
view) echo '{"number":7,"url":"u","state":"OPEN","title":"T","isDraft":false}' ;;
checks) echo 'HTTP 502: Bad Gateway' >&2; exit 1 ;;
esac`);
  expect(await run(Pr.prStatus(repo))).toMatchObject({ state: "pr", checks: [], checksUnavailable: true });
  // Four fake-gh rounds: ~2 s alone, past the 5 s default under the full server suite.
}, 30_000);

test("S5: a branch whose upstream has another name: gh gets the remote branch's name", async () => {
  const { path, repo } = project();
  git(path, "checkout", "-q", "-b", "feat");
  writeFileSync(join(path, "g.txt"), "g\n");
  git(path, "add", "g.txt");
  git(path, "commit", "-q", "-m", "Add g");
  git(path, "push", "-q", "-u", "origin", "feat:feature-x");
  const seen = join(dir, `gh-args-${n}.txt`);
  fakeGh(`echo "$@" >> ${seen}; case "$2" in
view) echo 'no pull requests found for branch "feature-x"' >&2; exit 1 ;;
create) echo https://github.com/o/r/pull/10 ;;
esac`);
  expect(await run(Pr.prStatus(repo))).toMatchObject({ state: "none", branch: "feat", pushed: true });
  await run(Pr.prCreate(repo, { title: "Add g", body: "", draft: false, base: "main" }));
  const args = readFileSync(seen, "utf8");
  expect(args).toContain("pr view feature-x --json");
  expect(args).toContain("pr create --head feature-x --base main");
});

test("gh pr checks: exit 1 counts only with a list or gh's 'no checks reported'", () => {
  const fail = (stdout: string, stderr: string, exitCode: number | null = 1) => ({ ok: false as const, failure: "exit" as const, stdout, stderr, exitCode });
  expect(checksFrom({ ok: true, stdout: '[{"name":"a","bucket":"pass"}]', exitCode: 8 })).toHaveLength(1);
  expect(checksFrom({ ok: true, stdout: "", exitCode: 0 })).toEqual([]);
  expect(checksFrom({ ok: true, stdout: "garbage", exitCode: 0 })).toBeNull();
  expect(checksFrom(fail('[{"name":"a","bucket":"fail"}]', ""))).toHaveLength(1);
  expect(checksFrom(fail("", "no checks reported on the 'feat' branch"))).toEqual([]);
  expect(checksFrom(fail("", "error connecting to api.github.com"))).toBeNull();
  expect(checksFrom(fail("{}", ""))).toBeNull();
  expect(checksFrom(fail("", "boom", 2))).toBeNull();
  expect(checksFrom({ ok: false, failure: "timeout", stdout: "", stderr: "", exitCode: null })).toBeNull();
});

test("UI v2 Pull requests: gh pr list per project, a hint when gh cannot answer", async () => {
  const { repo } = project();
  const seen = join(dir, `gh-args-${n}.txt`);
  const pr = {
    number: 7,
    url: "https://github.com/o/r/pull/7",
    title: "Lane drags keep the goal filter",
    state: "OPEN",
    isDraft: false,
    reviewDecision: "REVIEW_REQUIRED",
    mergeable: "MERGEABLE",
    headRefName: "aftermath/lane-drag",
    baseRefName: "main",
    additions: 88,
    deletions: 6,
    updatedAt: "2026-12-13T10:00:00Z",
    createdAt: "2026-12-12T10:00:00Z",
    statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
    author: { login: "ana" },
  };
  fakeGh(`echo "$@" >> ${seen}; echo '${JSON.stringify([pr])}'`);
  const listed = await run(Pr.prList(repo, { id: "p1", name: "aftermath" }, "open", new Set(["aftermath/lane-drag"])));
  expect(listed).toEqual({
    items: [
      {
        projectId: "p1",
        projectName: "aftermath",
        number: 7,
        url: pr.url,
        title: pr.title,
        head: "aftermath/lane-drag",
        base: "main",
        prState: "OPEN",
        isDraft: false,
        reviewDecision: "REVIEW_REQUIRED",
        mergeable: "MERGEABLE",
        checks: "failing",
        failing: 1,
        additions: 88,
        deletions: 6,
        updatedAt: pr.updatedAt,
        createdAt: pr.createdAt,
        byAgent: true,
        author: "ana",
        // The stand-in answers the `review-requested:@me` search with it too: asked of the owner.
        reviewRequested: true,
      },
    ],
  });
  expect(readFileSync(seen, "utf8")).toContain("pr list --author @me --state open --limit 50 --json");
  expect(readFileSync(seen, "utf8")).toContain("pr list --search review-requested:@me --state open");
  // Asked of others only: "Review requested", not "Needs your review".
  fakeGh(`echo "$@" >> ${seen}; case "$*" in *review-requested*) echo '[]' ;; *) echo '${JSON.stringify([pr])}' ;; esac`);
  const others = await run(Pr.prList(repo, { id: "p1", name: "aftermath" }, "open", new Set(), "anyone"));
  expect("items" in others ? others.items.map((i) => i.reviewRequested) : others).toEqual([false]);
  // UI v3: everyone's pull requests leave the author out.
  await run(Pr.prList(repo, { id: "p1", name: "aftermath" }, "merged", new Set(), "anyone"));
  expect(readFileSync(seen, "utf8")).toContain("pr list --state merged --limit 50 --json");

  // `--state closed` answers merged PRs too: the Closed tab keeps only the closed ones.
  fakeGh(`echo '${JSON.stringify([{ ...pr, number: 8, state: "MERGED" }, { ...pr, number: 9, state: "CLOSED" }])}'`);
  const closed = await run(Pr.prList(repo, { id: "p1", name: "aftermath" }, "closed", new Set()));
  expect("items" in closed ? closed.items.map((i) => [i.number, i.prState]) : closed).toEqual([[9, "CLOSED"]]);

  fakeGh(`echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4`);
  expect(await run(Pr.prList(repo, { id: "p1", name: "aftermath" }, "merged", new Set()))).toEqual({ hint: GH_HINTS["no-auth"] });
  fakeGh(`echo 'not json'`);
  expect(await run(Pr.prList(repo, { id: "p1", name: "aftermath" }, "open", new Set()))).toEqual({ hint: "gh answered something unreadable" });
});

test("gh pr list: the checks rollup and the agent's branches", () => {
  expect(rollupOf(undefined)).toEqual({ checks: "none", failing: 0 });
  expect(rollupOf([])).toEqual({ checks: "none", failing: 0 });
  expect(rollupOf([{ status: "COMPLETED", conclusion: "SUCCESS" }, { state: "SUCCESS" }, { status: "COMPLETED", conclusion: "SKIPPED" }])).toEqual({
    checks: "passing",
    failing: 0,
  });
  expect(rollupOf([{ status: "IN_PROGRESS", conclusion: "" }, { status: "COMPLETED", conclusion: "SUCCESS" }])).toEqual({ checks: "pending", failing: 0 });
  expect(rollupOf([{ state: "PENDING" }])).toEqual({ checks: "pending", failing: 0 });
  expect(rollupOf([{ status: "IN_PROGRESS" }, { state: "ERROR" }, { status: "COMPLETED", conclusion: "FAILURE" }])).toEqual({ checks: "failing", failing: 2 });
  const [one] = parsePrList('[{"number":2,"headRefName":"me/x","additions":-1,"createdAt":"2026-12-01T00:00:00Z"}]', { id: "p", name: "n" }, new Set(["other"]));
  expect(one).toMatchObject({ number: 2, head: "me/x", byAgent: false, additions: 0, checks: "none", isDraft: false, createdAt: "2026-12-01T00:00:00Z" });
  expect(parsePrList("{}", { id: "p", name: "n" }, new Set())).toEqual([]);
  // Git page: the comment count (gh's list, or the jq's number) and the reviewers, reviewed first, once each.
  const [two] = parsePrList(
    '[{"number":3,"comments":2,"latestReviews":[{"author":{"login":"ana"}}],"reviewRequests":[{"login":"bo"},{"login":"ana"},{"name":"core"}]}]',
    { id: "p", name: "n" },
    new Set(),
  );
  expect(two).toMatchObject({ comments: 2, reviewers: ["ana", "bo", "core"] });
  expect(one).not.toHaveProperty("comments");
  expect(one).not.toHaveProperty("reviewers");
});

test("gh output parsers", () => {
  expect(parsePrView('{"number":1,"state":"MERGED","isDraft":true}')).toMatchObject({ number: 1, prState: "MERGED", isDraft: true, url: "" });
  expect(parseChecks("")).toEqual([]);
  expect(parseChecks('[{"name":"a","state":"SUCCESS"}]')).toEqual([{ name: "a", bucket: "success", link: "", workflow: "" }]);
});

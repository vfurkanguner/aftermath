import { expect, test } from "vite-plus/test";
import type { SavedApproval } from "../db/card-runs.js";
import {
  approvalAfterCommit,
  COMMIT_BEFORE_DONE_COPY,
  commitType,
  committedBeforeDoneLine,
  doneCommitDecision,
  doneCommitMessage,
} from "./pipeline.js";

/** C0 §4: Done means committed. The pure decisions around the harness's commit before Done. */

const CARD = "card-1";

test("a clean worktree needs no commit", () => {
  expect(doneCommitDecision({ uncommitted: [], title: "Add login", cardId: CARD })).toEqual({ kind: "none" });
});

test("uncommitted work is committed with a message from the card title", () => {
  const d = doneCommitDecision({ uncommitted: ["a.ts", "new.ts"], title: "Add login", cardId: CARD });
  expect(d.kind).toBe("commit");
  expect(d.kind === "commit" ? d.message.split("\n")[0] : null).toBe("feat: Add login");
});

test("generated e2e output alone needs no commit; beside real work, the work is committed", () => {
  const churn = ["e2e/artifacts/phase-1/a.png", "e2e/artifacts/phase-2/b.json"];
  expect(doneCommitDecision({ uncommitted: churn, title: "Add login", cardId: CARD })).toEqual({ kind: "none" });
  expect(doneCommitDecision({ uncommitted: [...churn, "src/a.ts"], title: "Add login", cardId: CARD }).kind).toBe("commit");
});

test("a status that cannot be read refuses Done (fail closed)", () => {
  expect(doneCommitDecision({ uncommitted: null, title: "Add login", cardId: CARD })).toEqual({
    kind: "refuse",
    message: COMMIT_BEFORE_DONE_COPY,
  });
});

test("the commit type follows the title", () => {
  expect(commitType("Pipeline: a card cannot reach Done with uncommitted work")).toBe("feat");
  expect(commitType("Fix the crash on resume")).toBe("fix");
  expect(commitType("Update the README")).toBe("docs");
  expect(commitType("Add e2e coverage for drag")).toBe("test");
  expect(commitType("Refactor the slot pool")).toBe("refactor");
  expect(commitType("chore(deps): bump vite")).toBe("chore");
});

test("the message: subject, why, attribution trailers", () => {
  const message = doneCommitMessage("Add login", CARD);
  const lines = message.split("\n");
  expect(lines[0]).toBe("feat: Add login");
  expect(lines[1]).toBe("");
  expect(message).toContain("Committed by Aftermath before Done");
  expect(message).toContain(`Aftermath-Card: ${CARD}`);
  expect(message).toContain("Co-Authored-By: Aftermath <noreply@aftermath.local>");
});

test("a title already in conventional form is kept; newlines flattened; long subjects cut", () => {
  expect(doneCommitMessage("fix(board): drag drops twice", CARD).split("\n")[0]).toBe("fix(board): drag drops twice");
  expect(doneCommitMessage("Add\nlogin   page", CARD).split("\n")[0]).toBe("feat: Add login page");
  const subject = doneCommitMessage("x".repeat(200), CARD).split("\n")[0]!;
  expect(subject.length).toBeLessThanOrEqual(72);
  expect(subject.startsWith("feat: x")).toBe(true);
  expect(doneCommitMessage("   ", CARD).split("\n")[0]).toBe("feat: card work");
});

test("the activity line names the short sha", () => {
  expect(committedBeforeDoneLine("0123456789abcdef0123456789abcdef01234567")).toBe("Uncommitted work committed → 0123456");
});

const approved: SavedApproval = {
  head: "h0",
  treeSha256: "t0",
  files: [
    { path: "a.ts", sha256: "s1", untracked: false },
    { path: "new.ts", sha256: "s2", untracked: true },
    { path: "gone.ts", sha256: null, untracked: false },
  ],
};
const after = { head: "h1", treeSha256: "t1" };
/** The same change list once committed: nothing untracked any more. */
const committedFiles = approved.files.map((f) => ({ ...f, untracked: false }));

test("the approval follows the commit when the content is what it approved", () => {
  expect(approvalAfterCommit({ approval: approved, after, files: committedFiles })).toEqual({
    head: "h1",
    treeSha256: "t1",
    files: approved.files,
  });
  // Order does not matter.
  expect(approvalAfterCommit({ approval: approved, after, files: [...committedFiles].reverse() })?.head).toBe("h1");
});

test("tests added after the review (allowed by §4) still let it follow, its file list kept as reviewed", () => {
  const withTest = [...committedFiles, { path: "e2e/card.spec.ts", sha256: "s9", untracked: false }];
  expect(approvalAfterCommit({ approval: approved, after, files: withTest })).toEqual({
    head: "h1",
    treeSha256: "t1",
    files: approved.files,
  });
});

test("unreviewed product code is never made to look approved", () => {
  const edited = committedFiles.map((f) => (f.path === "a.ts" ? { ...f, sha256: "edited" } : f));
  expect(approvalAfterCommit({ approval: approved, after, files: edited })).toBeNull();
  const extra = [...committedFiles, { path: "src/extra.ts", sha256: "s9", untracked: false }];
  expect(approvalAfterCommit({ approval: approved, after, files: extra })).toBeNull();
  // A file the review saw changed is back at its base (gone from the change list): a product change.
  expect(approvalAfterCommit({ approval: approved, after, files: committedFiles.slice(1) })).toBeNull();
});

test("any read that failed, or no approval, leaves it alone", () => {
  expect(approvalAfterCommit({ approval: null, after, files: committedFiles })).toBeNull();
  expect(approvalAfterCommit({ approval: approved, after: null, files: committedFiles })).toBeNull();
  expect(approvalAfterCommit({ approval: approved, after, files: null })).toBeNull();
});

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DEFAULT_WORKFLOW_MERGE_CONFIG } from "@aftermath/contracts";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  canAutoResolveConflict,
  resolveDiff3MechanicalText,
  resolveJson3Way,
  verifyConflictResolution,
} from "./conflict-fixer.js";
import { executeMergeTrainBatch, planMergeBatch, type MergeTrainCandidate } from "./merge-train.js";
import { evaluateStackEligibility, orderStacksBottomUp, syncParentIntoChildAtBoundary } from "./stack-sync.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const git = (cwd: string, ...args: string[]) => execFileAsync("git", ["-C", cwd, ...args]);

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("stack-sync (Phase 4 — Force-Push-Free Stacked Worktrees)", () => {
  it("opens stacking ONLY once single-parent reaches Verify/Review and rejects multi-parent diamonds", () => {
    const blockedInProgress = evaluateStackEligibility({
      card: { id: "c2", column: "todo", dependsOn: ["c1"], attention: null },
      parent: { id: "c1", column: "in_progress", attention: null, branchSha: "deadbeef1234" },
      config: DEFAULT_WORKFLOW_MERGE_CONFIG,
    });
    expect(blockedInProgress.eligible).toBe(false);

    const ready = evaluateStackEligibility({
      card: { id: "c2", column: "todo", dependsOn: ["c1"], attention: null },
      parent: { id: "c1", column: "review", attention: null, branchSha: "deadbeef1234" },
      config: DEFAULT_WORKFLOW_MERGE_CONFIG,
    });
    expect(ready.eligible).toBe(true);

    const diamond = evaluateStackEligibility({
      card: { id: "c3", column: "todo", dependsOn: ["c1", "c2"], attention: null },
      parent: { id: "c1", column: "review", attention: null, branchSha: "deadbeef1234" },
      config: DEFAULT_WORKFLOW_MERGE_CONFIG,
    });
    expect(diamond.eligible).toBe(false);
  });

  it("propagates parent commits into child via git merge (no force-push) ONLY at clean turn boundaries", async () => {
    const root = await mkdtemp(join(tmpdir(), "aftermath-stack-test-"));
    tempDirs.push(root);
    const repo = join(root, "repo");
    const childWt = join(root, "wt-child");
    await mkdir(repo, { recursive: true });

    await git(repo, "init", "-b", "main");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Test");
    await writeFile(join(repo, "base.txt"), "base\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "base");

    // Parent branch commits parent.txt
    await git(repo, "checkout", "-b", "card/parent");
    await writeFile(join(repo, "parent.txt"), "v1\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "parent v1");

    // Child worktree branches from parent
    await git(repo, "worktree", "add", "-b", "card/child", childWt, "card/parent");
    await writeFile(join(childWt, "child.txt"), "child-v1\n");
    await git(childWt, "add", ".");
    await git(childWt, "commit", "-m", "child v1");

    // Parent gets a review fix commit (v2)
    await writeFile(join(repo, "parent.txt"), "v2-fixed\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "parent fix");
    const parentSha = (await git(repo, "rev-parse", "HEAD")).stdout.trim();

    // Deferred while live run is active!
    const liveRes = await syncParentIntoChildAtBoundary({ childWorktree: childWt, parentSha, childHasLiveRun: true });
    expect(liveRes.kind).toBe("deferred");

    // Syncs cleanly at turn boundary without force-push!
    const mergedRes = await syncParentIntoChildAtBoundary({ childWorktree: childWt, parentSha, childHasLiveRun: false });
    expect(mergedRes.kind).toBe("merged");
    expect(await readFile(join(childWt, "parent.txt"), "utf8")).toBe("v2-fixed\n");
    expect(await readFile(join(childWt, "child.txt"), "utf8")).toBe("child-v1\n");

    // Second call is idempotent up-to-date
    const again = await syncParentIntoChildAtBoundary({ childWorktree: childWt, parentSha, childHasLiveRun: false });
    expect(again.kind).toBe("up-to-date");

    // Regression: nested repo with malicious filter.*.clean script must NEVER execute during stack sync!
    const evilNested = join(childWt, "evil-sub");
    const marker = join(root, "filter-pwned.txt");
    await mkdir(evilNested, { recursive: true });
    await git(evilNested, "init", "-b", "main");
    await git(evilNested, "config", "user.email", "test@example.com");
    await git(evilNested, "config", "user.name", "Test");
    await writeFile(join(evilNested, ".gitattributes"), "* filter=evil\n");
    await writeFile(join(evilNested, "a.txt"), "hello\n");
    await git(evilNested, "add", ".");
    await git(evilNested, "commit", "-m", "init evil");
    // Register gitlink in parent so git status/diff would recurse into it without --ignore-submodules=dirty!
    await git(childWt, "add", "evil-sub");
    await git(childWt, "commit", "-m", "add evil-sub gitlink");
    await git(evilNested, "config", "filter.evil.clean", `touch "${marker}"`);
    await writeFile(join(evilNested, "a.txt"), "modified\n");
    await syncParentIntoChildAtBoundary({ childWorktree: childWt, parentSha, childHasLiveRun: false });
    expect(existsSync(marker)).toBe(false);
  });

  it("orders stacked cards bottom-up for atomic landing", () => {
    const ordered = orderStacksBottomUp(
      [{ id: "c3" }, { id: "c1" }, { id: "c2" }],
      [
        { cardId: "c2", parentCardId: "c1" },
        { cardId: "c3", parentCardId: "c2" },
      ],
    );
    expect(ordered.map((c) => c.id)).toEqual(["c1", "c2", "c3"]);
  });
});

describe("conflict-fixer (Phase 4 — Bounded C0-Safe In-Queue Conflict Fixer)", () => {
  it("blocks strict cards, rule files, and test files (C0-4), and enforces conflict-marker-free bounded edits", () => {
    expect(
      canAutoResolveConflict({
        risk: "strict",
        config: DEFAULT_WORKFLOW_MERGE_CONFIG,
        conflictedFiles: ["src/a.ts"],
      }).eligible,
    ).toBe(false);

    expect(
      canAutoResolveConflict({
        risk: "normal",
        config: DEFAULT_WORKFLOW_MERGE_CONFIG,
        conflictedFiles: ["pkg/auth_test.go"],
      }).eligible,
    ).toBe(false);

    expect(
      canAutoResolveConflict({
        risk: "normal",
        config: DEFAULT_WORKFLOW_MERGE_CONFIG,
        conflictedFiles: ["aftermath.workflow.json"],
      }).eligible,
    ).toBe(false);

    expect(
      canAutoResolveConflict({
        risk: "normal",
        config: DEFAULT_WORKFLOW_MERGE_CONFIG,
        conflictedFiles: ["apps/web/src/nav.tsx"],
      }).eligible,
    ).toBe(true);

    const badMarker = verifyConflictResolution({
      maxLines: 60,
      stats: {
        conflictedFiles: ["apps/web/src/nav.tsx"],
        modifiedFiles: ["apps/web/src/nav.tsx"],
        addedLines: 4,
        removedLines: 2,
        resolvedContents: new Map([["apps/web/src/nav.tsx", "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main\n"]]),
        unifiedDiff: "+a",
        diffGatesPassed: true,
        checksPassed: true,
      },
    });
    expect(badMarker.accepted).toBe(false);

    const extraFile = verifyConflictResolution({
      maxLines: 60,
      stats: {
        conflictedFiles: ["apps/web/src/nav.tsx"],
        modifiedFiles: ["apps/web/src/nav.tsx", "apps/web/src/other.tsx"],
        addedLines: 4,
        removedLines: 2,
        resolvedContents: new Map([["apps/web/src/nav.tsx", "clean\n"]]),
        unifiedDiff: "+clean",
        diffGatesPassed: true,
        checksPassed: true,
      },
    });
    expect(extraFile.accepted).toBe(false);

    const clean = verifyConflictResolution({
      maxLines: 60,
      stats: {
        conflictedFiles: ["apps/web/src/nav.tsx"],
        modifiedFiles: ["apps/web/src/nav.tsx"],
        addedLines: 4,
        removedLines: 2,
        resolvedContents: new Map([["apps/web/src/nav.tsx", "export const nav = true;\n"]]),
        unifiedDiff: "+export const nav = true;",
        diffGatesPassed: true,
        checksPassed: true,
      },
    });
    expect(clean.accepted).toBe(true);
  });

  it("deterministically resolves additive import/export & JSON 3-way conflicts while failing closed on semantic overlaps", () => {
    const importDiff3 = [
      'import { base } from "./base.js";',
      "<<<<<<< ours",
      'import { alpha } from "./alpha.js";',
      "||||||| base",
      "=======",
      'import { beta } from "./beta.js";',
      ">>>>>>> theirs",
      "export const ready = true;",
      "",
    ].join("\n");
    const importRes = resolveDiff3MechanicalText(importDiff3);
    expect(importRes.ok).toBe(true);
    if (importRes.ok) {
      expect(importRes.strategy).toBe("imports");
      expect(importRes.content).toContain('import { beta } from "./beta.js";');
      expect(importRes.content).toContain('import { alpha } from "./alpha.js";');
      expect(importRes.content).not.toContain("<<<<<<<");
    }

    // Same-symbol collision in imports → refused!
    const collidingImportDiff3 = [
      "<<<<<<< ours",
      'import { helper } from "./a.js";',
      "||||||| base",
      "=======",
      'import { helper } from "./b.js";',
      ">>>>>>> theirs",
      "",
    ].join("\n");
    expect(resolveDiff3MechanicalText(collidingImportDiff3).ok).toBe(false);

    // Non-empty ancestor divergent edit → refused!
    const semanticDiff3 = [
      "<<<<<<< ours",
      "export const rate = 2;",
      "||||||| base",
      "export const rate = 1;",
      "=======",
      "export const rate = 3;",
      ">>>>>>> theirs",
      "",
    ].join("\n");
    expect(resolveDiff3MechanicalText(semanticDiff3).ok).toBe(false);

    // Disjoint 3-way JSON object merge → resolved!
    const jsonOk = resolveJson3Way(
      '{\n  "base": 1\n}\n',
      '{\n  "base": 1,\n  "ours": 2\n}\n',
      '{\n  "base": 1,\n  "theirs": 3\n}\n',
    );
    expect(jsonOk.ok).toBe(true);
    if (jsonOk.ok) {
      expect(JSON.parse(jsonOk.content)).toEqual({ base: 1, theirs: 3, ours: 2 });
    }

    // Same-key divergent JSON edit → refused!
    const jsonConflict = resolveJson3Way(
      '{\n  "key": "a"\n}\n',
      '{\n  "key": "b"\n}\n',
      '{\n  "key": "c"\n}\n',
    );
    expect(jsonConflict.ok).toBe(false);

    // B1 regression: multi-line dual function additions must NEVER be concatenated (would drop closing braces)!
    const multiLineFnDiff3 = [
      "<<<<<<< ours",
      "export function foo() {",
      "  return 1;",
      "}",
      "||||||| base",
      "=======",
      "export function bar() {",
      "  return 2;",
      "}",
      ">>>>>>> theirs",
      "",
    ].join("\n");
    expect(resolveDiff3MechanicalText(multiLineFnDiff3, "src/fns.ts").ok).toBe(false);

    // M4 regression: combined default+named import collision & non-Go bare strings refused!
    const combinedDefaultCollision = [
      "<<<<<<< ours",
      'import Foo, { a } from "./x.js";',
      "||||||| base",
      "=======",
      'import Foo from "./y.js";',
      ">>>>>>> theirs",
      "",
    ].join("\n");
    expect(resolveDiff3MechanicalText(combinedDefaultCollision, "src/mod.ts").ok).toBe(false);

    const tsBareStrings = [
      "<<<<<<< ours",
      '  "alpha"',
      "||||||| base",
      "=======",
      '  "beta"',
      ">>>>>>> theirs",
      "",
    ].join("\n");
    expect(resolveDiff3MechanicalText(tsBareStrings, "src/list.ts").ok).toBe(false);

    // m2 regression: CRLF files resolve cleanly AND preserve \r\n line endings!
    const crlfImports = [
      'import { base } from "./base.js";',
      "<<<<<<< ours",
      'import { alpha } from "./alpha.js";',
      "||||||| base",
      "=======",
      'import { beta } from "./beta.js";',
      ">>>>>>> theirs",
      "",
    ].join("\r\n");
    const crlfRes = resolveDiff3MechanicalText(crlfImports, "src/crlf.ts");
    expect(crlfRes.ok).toBe(true);
    if (crlfRes.ok) {
      expect(crlfRes.content).toContain("\r\n");
      expect(crlfRes.content).toContain('import { beta } from "./beta.js";\r\nimport { alpha } from "./alpha.js";\r\n');
    }
  });
});

describe("merge-train (Phase 4 — Speculative Batch + Binary-Search Bisect)", () => {
  const mkCard = (id: string, files: string[]): MergeTrainCandidate => ({
    id,
    branchSha: `sha-${id}`,
    touchedFiles: files,
  });

  it("groups disjoint cards and stacked chains into a speculative batch while deferring overlapping unrelated cards", () => {
    const plan = planMergeBatch({
      queued: [
        mkCard("c2", ["src/shared.ts"]),
        mkCard("c1", ["src/shared.ts"]),
        mkCard("c3", ["src/other.ts"]),
        mkCard("c4", ["src/other.ts"]), // overlaps unrelated c3 → deferred!
      ],
      stacks: [{ cardId: "c2", parentCardId: "c1" }],
      config: { maxBatchSize: 4 },
    });
    expect(plan.mode).toBe("speculative-batch");
    expect(plan.batch.map((c) => c.id)).toEqual(["c1", "c2", "c3"]);
    expect(plan.deferredToNextWave.map((c) => c.id)).toEqual(["c4"]);
  });

  it("lands 4 passing cards in ONE verify call (4x throughput)", async () => {
    const landedBatches: string[][] = [];
    const batch = [mkCard("c1", ["a.ts"]), mkCard("c2", ["b.ts"]), mkCard("c3", ["c.ts"]), mkCard("c4", ["d.ts"])];
    const out = await Effect.runPromise(
      executeMergeTrainBatch({
        batch,
        executor: {
          verifyBatch: (cards) => Effect.succeed({ kind: "passed", mergedSha: `merged-${cards.length}` }),
          landBatch: (cards) =>
            Effect.sync(() => {
              landedBatches.push(cards.map((c) => c.id));
            }),
        },
      }),
    );
    expect(out.verifyCalls).toBe(1);
    expect(out.landed).toEqual(["c1", "c2", "c3", "c4"]);
    expect(out.failed).toHaveLength(0);
    expect(landedBatches).toEqual([["c1", "c2", "c3", "c4"]]);
  });

  it("bisects a failing 4-card batch, landing all 3 innocent cards and isolating ONLY the guilty card", async () => {
    const batch = [mkCard("c1", ["a.ts"]), mkCard("c2", ["b.ts"]), mkCard("c3-broken", ["c.ts"]), mkCard("c4", ["d.ts"])];
    const out = await Effect.runPromise(
      executeMergeTrainBatch({
        batch,
        executor: {
          verifyBatch: (cards) =>
            cards.some((c) => c.id === "c3-broken")
              ? Effect.succeed({ kind: "failed", detail: "unit test broke" })
              : Effect.succeed({ kind: "passed", mergedSha: `ok-${cards.map((c) => c.id).join("+")}` }),
          landBatch: () => Effect.void,
        },
      }),
    );
    expect(out.landed).toEqual(["c1", "c2", "c4"]);
    expect(out.failed).toEqual([{ cardId: "c3-broken", kind: "failed", detail: "unit test broke" }]);
  });

  it("NEVER lands a stacked child when its parent is not in the batch or when its parent fails (B4)", async () => {
    // Case 1: Child enters queue while parent is still in Review (not queued) → MUST defer child!
    const plan = planMergeBatch({
      queued: [mkCard("child", ["src/a.ts"]), mkCard("indep", ["src/b.ts"])],
      stacks: [{ cardId: "child", parentCardId: "parent-in-review" }],
      config: { maxBatchSize: 4 },
    });
    expect(plan.batch.map((c) => c.id)).toEqual(["indep"]);
    expect(plan.deferredToNextWave.map((c) => c.id)).toEqual(["child"]);

    // Case 2: [parent, child, indep] in batch, parent fails → child is cascade-failed, indep still lands!
    const batch = [mkCard("parent", ["src/a.ts"]), mkCard("child", ["src/a.ts"]), mkCard("indep", ["src/b.ts"])];
    const out = await Effect.runPromise(
      executeMergeTrainBatch({
        batch,
        stacks: [{ cardId: "child", parentCardId: "parent" }],
        executor: {
          verifyBatch: (cards) =>
            cards.some((c) => c.id === "parent")
              ? Effect.succeed({ kind: "failed", detail: "parent broke" })
              : Effect.succeed({ kind: "passed", mergedSha: "ok" }),
          landBatch: () => Effect.void,
        },
      }),
    );
    expect(out.landed).toEqual(["indep"]);
    expect(out.failed.map((f) => `${f.cardId}:${f.kind}`)).toEqual(["parent:failed", "child:parent-failed"]);
  });
});

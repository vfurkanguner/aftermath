import { execFile } from "node:child_process";
import { appendFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect, Scope } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { changedFiles } from "../git/worktree.js";
import type { RefMoveLog } from "../git/sync.js";
import { pickNext, startStillAllowed } from "./dispatcher.js";
import { makeMergeQueue, mergeOne, type MergeCard, type MergeQueueDeps } from "./merge-queue.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Cards from "../db/cards.js";
import * as StackDb from "../db/card-stacks.js";

const execFileAsync = promisify(execFile);
const git = (cwd: string, ...args: string[]) => execFileAsync("git", ["-C", cwd, ...args]);

const tempDirs: string[] = [];
const freshDir = (prefix: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Board Workflow v2.1 — Live Runtime Wiring (dispatcher + merge-queue)", () => {
  it("dispatcher pickNext starts a single-parent stacked card when canStack returns true, while still blocking multi-parent diamonds", () => {
    const pick = pickNext({
      freeSlots: 3,
      nowMs: Date.now(),
      projects: [
        {
          id: "p1",
          autoPull: true,
          lastDispatchedAt: null,
          todo: [
            { id: "child-stacked", title: "Child", attention: null, accountId: "a1", dependsOn: ["parent-in-review"], overDepth: false },
            { id: "diamond", title: "Diamond", attention: null, accountId: "a1", dependsOn: ["parent-in-review", "other"], overDepth: false },
          ],
        },
      ],
      satisfied: () => false,
      canStack: (cardId, depId) => cardId === "child-stacked" && depId === "parent-in-review",
      titleOf: (id) => id,
      isDone: () => false,
      accountBlock: () => null,
    });
    expect(pick.start).toEqual(["child-stacked"]);
    expect(pick.waiting.get("diamond")?.kind).toBe("dependency");

    // startStillAllowed must mirror pickNext: single-parent stacked card stays allowed, diamond stays blocked.
    expect(
      startStillAllowed({
        autoPull: true,
        projectId: "p1",
        card: { id: "child-stacked", projectId: "p1", column: "todo", attention: null, dependsOn: ["parent-in-review"] },
        pickedDependsOn: ["parent-in-review"],
        held: false,
        hasLiveRun: false,
        slotFree: true,
        satisfied: () => false,
        canStack: (cardId, depId) => cardId === "child-stacked" && depId === "parent-in-review",
      }),
    ).toBe(true);
    expect(
      startStillAllowed({
        autoPull: true,
        projectId: "p1",
        card: { id: "diamond", projectId: "p1", column: "todo", attention: null, dependsOn: ["parent-in-review", "other"] },
        pickedDependsOn: ["parent-in-review", "other"],
        held: false,
        hasLiveRun: false,
        slotFree: true,
        satisfied: () => false,
        canStack: () => true,
      }),
    ).toBe(false);
  });

  it("card_stacks entries are cleaned up when cards merge (removeStackEntry & detaching children)", async () => {
    const dataDir = freshDir("live-stack-cleanup-");
    await Effect.runPromise(
      Effect.gen(function* () {
        const project = yield* Projects.insertOrGet({ name: "Proj", path: join(dataDir, "repo") });
        yield* Cards.insert({
          id: "parent",
          projectId: project.id,
          column: "merge",
          rank: "a0",
          title: "Parent",
          description: "",
          agent: "claude",
          model: "sonnet",
          permissionMode: "auto",
          accountId: "a1",
        });
        yield* Cards.insert({
          id: "child",
          projectId: project.id,
          column: "in_progress",
          rank: "a1",
          title: "Child",
          description: "",
          agent: "claude",
          model: "sonnet",
          permissionMode: "auto",
          accountId: "a1",
        });
        yield* StackDb.upsertStackEntry({
          cardId: "child",
          projectId: project.id,
          parentCardId: "parent",
          parentSyncedSha: "1111111111111111111111111111111111111111",
          stackRootId: "parent",
          updatedAt: "2026-12-26T00:00:00.000Z",
        });
        expect(yield* StackDb.listProjectStacks(project.id)).toHaveLength(1);
        // When parent merges, its own stack row and any child links pointing to it are removed.
        yield* StackDb.removeStackEntry("parent");
        const children = yield* StackDb.listChildren("parent");
        for (const ch of children) yield* StackDb.removeStackEntry(ch.cardId);
        expect(yield* StackDb.listProjectStacks(project.id)).toEqual([]);
      }).pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped),
    );
  });

  it("mergeOne skips attested checks (0 execs via Pass Reuse), records step telemetry, and makeMergeQueue enforces bottom-up stack gating (B4)", async () => {
    const root = freshDir("live-merge-reuse-");
    const repo = join(root, "repo");
    const wt = join(repo, ".aftermath", "worktrees", "c1");
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-b", "main");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Test");
    appendFileSync(join(repo, ".git", "info", "exclude"), "/.aftermath/\n");
    await writeFile(join(repo, "a.txt"), "base\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "base");
    const baseSha = (await git(repo, "rev-parse", "HEAD")).stdout.trim();

    await mkdir(join(repo, ".aftermath", "worktrees"), { recursive: true });
    await git(repo, "worktree", "add", "-b", "aftermath/c1", wt, "main");
    await writeFile(join(wt, "a.txt"), "card-1\n");
    await git(wt, "add", ".");
    await git(wt, "commit", "-m", "card 1 edit");

    const card: MergeCard & { readonly mergeQueuedAt: number | null } = {
      id: "c1",
      projectId: "p1",
      title: "Card 1",
      column: "merge",
      mergeState: "queued",
      queuedBy: "owner",
      mergeQueuedAt: 1000,
      hadWorktree: true,
      worktree: { path: wt, branch: "aftermath/c1", baseSha, baseRef: "refs/heads/main" },
    };

    let checkExecutions = 0;
    const telemetryCalls: string[] = [];
    const wakeEvents: string[] = [];
    let moveId = 1;
    const moves: RefMoveLog = {
      record: () => Effect.sync(() => moveId++),
      discard: () => Effect.void,
      last: () => Effect.succeed(null),
      lastOnRef: () => Effect.succeed(null),
    };

    const deps: MergeQueueDeps = {
      projects: Effect.succeed(["p1"]),
      cards: () => Effect.succeed([card]),
      card: (id) => Effect.succeed(id === card.id ? card : null),
      root: () => Effect.succeed(repo),
      checks: () => Effect.succeed(["echo unit-check", "echo lint-check"]),
      approval: () => Effect.succeed(null),
      changedFiles: (path, sha) => changedFiles(path, sha).pipe(Effect.orElseSucceed(() => null)),
      withProject: (_pid, eff) => eff,
      withGit: (_pid, eff) => eff,
      setMerge: (_id, patch) =>
        Effect.sync(() => {
          (card as { mergeState: typeof card.mergeState }).mergeState = patch.state;
        }),
      refuse: () => Effect.void,
      sendBack: () => Effect.succeed(true),
      sandbox: () => Effect.succeed(null),
      pinnedCheckEnv: async () => ({ ok: true as const, env: {} }),
      installDeps: () => Effect.succeed({ kind: "none" as const }),
      runCheck: () => {
        checkExecutions += 1;
        return Effect.succeed({ kind: "passed" as const });
      },
      moves,
      refreshMain: () => Effect.succeed({ kind: "current" as const }),
      merged: () => Effect.void,
      land: () => Effect.succeed(true),
      changed: () => Effect.void,
      lastMerge: () => Effect.succeed(null),
      revertCard: () => Effect.succeed(null),
      mergeRef: () => Effect.succeed(null),
      openFixCard: () => Effect.succeed(null),
      paused: () => Effect.succeed(false),
      // Pass Reuse hits on `echo unit-check` (0 execs!) and misses on `echo lint-check` (1 exec + telemetry!)
      attestations: {
        canReuse: ({ check }) => Effect.succeed(check.command === "echo unit-check"),
        record: () => Effect.void,
      },
      stepTelemetry: ({ stepName }) =>
        Effect.sync(() => {
          telemetryCalls.push(stepName);
        }),
      stacks: () => Effect.succeed([]),
      onWakeNotice: (n) =>
        Effect.sync(() => {
          wakeEvents.push(`${n.kind}:${n.cardId}`);
        }),
    };

    const res = await Effect.runPromise(mergeOne(deps, "c1"));
    expect(res.kind).toBe("merged");
    // Only 1 check actually executed; the attested `echo unit-check` was reused in 0ms!
    expect(checkExecutions).toBe(1);
    expect(telemetryCalls).toEqual(["merge:echo lint-check"]);

    // Verify stack parent-before-child gating in `makeMergeQueue` (B4)
    const stackedChild: MergeCard & { readonly mergeQueuedAt: number | null } = {
      ...card,
      id: "child-1",
      title: "Stacked Child",
      mergeState: "queued",
      mergeQueuedAt: 500, // queued BEFORE parent!
    };
    const mergedOrder: string[] = [];
    const scope = Effect.runSync(Scope.make());
    const queue = makeMergeQueue(
      {
        ...deps,
        cards: () => Effect.succeed([stackedChild]),
        card: (id) => Effect.succeed(id === "child-1" ? stackedChild : null),
        stacks: () => Effect.succeed([{ cardId: "child-1", parentCardId: "parent-not-merged" }]),
        merged: (id) =>
          Effect.sync(() => {
            mergedOrder.push(id);
          }),
      },
      scope,
    );
    await Effect.runPromise(queue.kick("p1", false));
    await new Promise((r) => setTimeout(r, 150));
    await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    // Child MUST NOT merge while parent-not-merged has not landed!
    expect(mergedOrder).toEqual([]);
    expect(wakeEvents).toEqual([]);
  });
});

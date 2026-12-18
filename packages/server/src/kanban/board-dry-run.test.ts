import type { DryRunEvent } from "@aftermath/contracts";
import { Effect, Fiber, Stream } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { type DryRunSpec, dryRunBoardSetup } from "./board-dry-run.js";

/* UI v3 P8a: the board setup's dry run, its git and commands faked. */

const base = (over: Partial<DryRunSpec> = {}): { spec: DryRunSpec; removed: string[]; ran: string[] } => {
  const removed: string[] = [];
  const ran: string[] = [];
  const spec: DryRunSpec = {
    projectId: "p",
    root: "/repo",
    worktreeSetup: "make setup",
    checks: ["pnpm typecheck", "pnpm lint"],
    profile: null,
    sandbox: () => Effect.succeed(null),
    head: Effect.succeed("a".repeat(40)),
    addWorktree: (slug) => Effect.succeed({ path: `/wt/${slug}`, branch: `aftermath/${slug}` }),
    removeWorktree: (path) => Effect.sync(() => void removed.push(path)),
    syncModules: () => Effect.succeed({ kind: "mirrored", added: 1, replaced: 0, removed: 0 }),
    runSetup: (_wt, command) => Effect.sync(() => (ran.push(command), { kind: "ran" as const })),
    runCheck: (s) => Effect.sync(() => (ran.push(s.command), { kind: "passed" as const })),
    pinnedEnv: async () => ({ ok: true, env: {} }),
    ...over,
  };
  return { spec, removed, ran };
};

const finals = (events: ReadonlyArray<DryRunEvent>) =>
  events.flatMap((e) => (e.kind === "step" && e.step.state !== "running" ? [`${e.step.kind}:${e.step.state}`] : []));

const collect = (spec: DryRunSpec) => Effect.runPromise(Stream.runCollect(dryRunBoardSetup(spec)).pipe(Effect.map((c) => [...c])));

describe("dryRunBoardSetup", () => {
  test("every step passes, in order, each announced running first, then done ok; the worktree is removed", async () => {
    const { spec, removed, ran } = base();
    const events = await collect(spec);
    expect(finals(events)).toEqual(["worktree:passed", "modules:passed", "setup:passed", "check:passed", "check:passed", "cleanup:passed"]);
    const first = events[0];
    expect(first?.kind === "step" && first.step.state === "running").toBe(true);
    expect(events.at(-1)).toEqual({ kind: "done", ok: true });
    expect(ran).toEqual(["make setup", "pnpm typecheck", "pnpm lint"]);
    expect(removed).toHaveLength(1);
  });

  test("a failed setup fails the run, skips the checks, and still removes the worktree", async () => {
    const { spec, removed, ran } = base({ runSetup: () => Effect.succeed({ kind: "failed", reason: "exit 1" }) });
    const events = await collect(spec);
    expect(finals(events)).toEqual(["worktree:passed", "modules:passed", "setup:failed", "check:skipped", "check:skipped", "cleanup:passed"]);
    expect(events.at(-1)).toEqual({ kind: "done", ok: false });
    expect(ran).toEqual([]);
    expect(removed).toHaveLength(1);
  });

  test("a failed check carries its output's tail", async () => {
    const { spec } = base({
      runCheck: (s) =>
        Effect.succeed(s.command === "pnpm lint" ? { kind: "failed", exitCode: 2, tail: "x.ts: bad\n", timedOut: false } : { kind: "passed" }),
    });
    const events = await collect(spec);
    const lint = events.find((e) => e.kind === "step" && e.step.label === "pnpm lint" && e.step.state === "failed");
    expect(lint?.kind === "step" ? lint.step.detail : null).toBe("Exited 2\n\nx.ts: bad");
    expect(events.at(-1)).toEqual({ kind: "done", ok: false });
  });

  test("no setup and no checks: both skipped, the run is ok", async () => {
    const { spec } = base({ worktreeSetup: "  ", checks: [] });
    expect(finals(await collect(spec))).toEqual(["worktree:passed", "modules:passed", "setup:skipped", "check:skipped", "cleanup:passed"]);
  });

  test("no commit: the worktree step fails and nothing else runs", async () => {
    const { spec, removed } = base({ head: Effect.succeed(null) });
    const events = await collect(spec);
    expect(finals(events)).toEqual(["worktree:failed"]);
    expect(events.at(-1)).toEqual({ kind: "done", ok: false });
    expect(removed).toEqual([]);
  });

  test("interrupted mid-check (the sheet closed): the worktree is still removed", async () => {
    const { spec, removed } = base({ runCheck: () => Effect.never });
    const fiber = Effect.runFork(Stream.runCollect(dryRunBoardSetup(spec)));
    await new Promise((r) => setTimeout(r, 50));
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(removed).toHaveLength(1);
  });

  test("interrupted while git makes the worktree: it is still removed once made", async () => {
    const { spec, removed } = base({
      addWorktree: (slug) => Effect.sleep(100).pipe(Effect.as({ path: `/wt/${slug}`, branch: `aftermath/${slug}` })),
    });
    const fiber = Effect.runFork(Stream.runCollect(dryRunBoardSetup(spec)));
    await new Promise((r) => setTimeout(r, 20));
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(removed).toHaveLength(1);
  });
});

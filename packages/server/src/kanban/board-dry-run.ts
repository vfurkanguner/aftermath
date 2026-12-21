import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  DryRunEvent,
  DryRunStep,
  ProjectProfile,
  SandboxPolicy,
  WorktreeError,
} from "@aftermath/contracts";
import { Cause, Effect, Queue, Stream } from "effect";
import { type CheckOutcome, checkCacheEnv, runCheck, tailLines } from "./merge-checks.js";
import { defaultPinnedCheckEnv, resolveChecks, unitTestSourceAt } from "./merge-queue.js";
import { projectName } from "./package-manager-pin.js";
import { type ModulesSync, syncWorktreeModules } from "./worktree-modules.js";
import { runWorktreeSetup, type WorktreeSetup } from "./worktree-setup.js";

/*
 * UI v3 P8a `DryRunBoardSetup`: the board's setup tried once without a card. A temp worktree from
 * the checkout's HEAD (the commit card worktrees start from), its `node_modules` mirrored from
 * main's as a card worktree's are (`worktree-modules.ts`), the stored worktree setup, then each
 * merge check as the queue resolves it for a merge that changes nothing (an "affected" check has
 * nothing to select: it is reported skipped). Every step streams as it starts and ends; the
 * worktree (and its branch) is removed at the end, also when the stream is interrupted. Logs carry
 * no paths, titles or commands.
 */

/** How long one dry run's check may take (shorter than a merge's: the owner is watching). */
export const DRY_RUN_CHECK_TIMEOUT_MS = 10 * 60_000;
const DETAIL_LINES = 30;

export interface DryRunSpec {
  readonly projectId: string;
  /** The project checkout. */
  readonly root: string;
  /** The stored worktree setup ("" none). */
  readonly worktreeSetup: string;
  /** The configured merge checks (`merge.checks`, else the profile's defaults). */
  readonly checks: ReadonlyArray<string>;
  readonly profile: ProjectProfile | null;
  /** The check sandbox for `cwd`; undefined: unavailable (the check step fails). */
  readonly sandbox: (cwd: string) => Effect.Effect<SandboxPolicy | null | undefined>;
  /** The checkout's HEAD commit (null: no commit). */
  readonly head: Effect.Effect<string | null, WorktreeError>;
  readonly addWorktree: (
    slug: string,
    sha: string,
  ) => Effect.Effect<{ readonly path: string; readonly branch: string }, WorktreeError>;
  readonly removeWorktree: (path: string, branch: string) => Effect.Effect<void, WorktreeError>;
  /** TEST seams. */
  readonly syncModules?: (
    root: string,
    worktree: string,
    baseSha: string,
  ) => Effect.Effect<ModulesSync>;
  readonly runSetup?: (
    worktree: string,
    command: string,
    baseSha: string,
  ) => Effect.Effect<WorktreeSetup>;
  readonly runCheck?: (spec: {
    readonly cwd: string;
    readonly command: string;
    readonly sandbox: SandboxPolicy | null;
    readonly env?: Readonly<Record<string, string>>;
  }) => Effect.Effect<CheckOutcome>;
  readonly pinnedEnv?: (
    root: string,
    tree: string,
  ) => Promise<
    | { readonly ok: true; readonly env: Record<string, string> }
    | { readonly ok: false; readonly reason: string }
  >;
  readonly log?: (line: string) => Effect.Effect<void>;
}

const failedDetail = (outcome: Extract<CheckOutcome, { kind: "failed" }>): string => {
  const how = outcome.timedOut
    ? "Timed out"
    : outcome.exitCode === null
      ? "Did not run"
      : `Exited ${outcome.exitCode}`;
  const tail = tailLines(outcome.tail, DETAIL_LINES);
  return tail === "" ? how : `${how}\n\n${tail}`;
};

/** The dry run's events, `done` last. Never fails: a problem is a failed step. */
export const dryRunBoardSetup = (spec: DryRunSpec): Stream.Stream<DryRunEvent> =>
  Stream.callback<DryRunEvent>(
    (queue) =>
      Effect.gen(function* () {
        const log = spec.log ?? (() => Effect.void);
        let index = 0;
        let ok = true;
        const emit = (step: DryRunStep) => Queue.offer(queue, { kind: "step", step });
        /** Runs one step: `running`, then its end (`passed`, `failed` or `skipped`, with a detail). */
        const step = <A>(
          kind: DryRunStep["kind"],
          label: string,
          body: Effect.Effect<A>,
          end: (a: A) => {
            readonly state: "passed" | "failed" | "skipped";
            readonly detail?: string;
          },
        ) =>
          Effect.gen(function* () {
            const at = index++;
            const started = Date.now();
            yield* emit({ index: at, kind, label, state: "running" });
            const a = yield* body;
            const r = end(a);
            if (r.state === "failed") ok = false;
            yield* emit({
              index: at,
              kind,
              label,
              state: r.state,
              durationMs: Math.max(0, Date.now() - started),
              ...(r.detail === undefined || r.detail === "" ? {} : { detail: r.detail }),
            });
            yield* log(`dry run ${spec.projectId} ${kind}:${r.state}`);
            return a;
          });

        const head = yield* spec.head.pipe(Effect.catch(() => Effect.succeed(null)));
        const slug = `dry-run-${randomBytes(4).toString("hex")}`;
        const acquire = step(
          "worktree",
          "Make a worktree",
          head === null
            ? Effect.succeed({
                kind: "failed" as const,
                why: "The checkout has no commit to start from.",
              })
            : spec.addWorktree(slug, head).pipe(
                Effect.map((w) => ({ kind: "made" as const, w })),
                Effect.catch((e) =>
                  Effect.succeed({
                    kind: "failed" as const,
                    why: `Git could not make the worktree (${e.reason}).`,
                  }),
                ),
              ),
          (r) => (r.kind === "made" ? { state: "passed" } : { state: "failed", detail: r.why }),
        );
        // The worktree is made uninterruptibly and removed at the end, also when the stream is
        // interrupted (the owner closed the sheet) at any point after git made it. The removal never
        // waits on the queue: its events are offered without suspending.
        const removeMade = (path: string, branch: string) =>
          Effect.gen(function* () {
            const at = index++;
            const started = Date.now();
            const label = "Remove the worktree";
            Queue.offerUnsafe(queue, {
              kind: "step",
              step: { index: at, kind: "cleanup", label, state: "running" },
            });
            const removed = yield* spec.removeWorktree(path, branch).pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false)),
            );
            if (!removed) ok = false;
            Queue.offerUnsafe(queue, {
              kind: "step",
              step: {
                index: at,
                kind: "cleanup",
                label,
                state: removed ? "passed" : "failed",
                durationMs: Math.max(0, Date.now() - started),
                ...(removed
                  ? {}
                  : { detail: "The worktree could not be removed: remove it from Worktrees." }),
              },
            });
            yield* log(`dry run ${spec.projectId} cleanup:${removed ? "passed" : "failed"}`);
          }).pipe(Effect.catchCause(() => Effect.void));
        yield* Effect.acquireUseRelease(
          acquire,
          (made) => {
            if (made.kind !== "made" || head === null) return Effect.void;
            const { path } = made.w;
            return Effect.gen(function* () {
              const modules = yield* step(
                "modules",
                "Mirror dependencies",
                (
                  spec.syncModules ??
                  ((root, worktree, baseSha) => syncWorktreeModules({ root, worktree, baseSha }))
                )(spec.root, path, head),
                (m) =>
                  m.kind === "failed"
                    ? { state: "failed", detail: m.reason }
                    : m.kind === "none"
                      ? {
                          state: "skipped",
                          detail: "No lockfile or no installed node_modules in the checkout.",
                        }
                      : { state: "passed" },
              );
              const setupCommand = spec.worktreeSetup.trim();
              const setup =
                modules.kind === "failed"
                  ? null
                  : yield* step(
                      "setup",
                      "Worktree setup",
                      setupCommand === ""
                        ? Effect.succeed<WorktreeSetup>({ kind: "none" })
                        : (
                            spec.runSetup ??
                            ((worktree, command, baseSha) =>
                              runWorktreeSetup({ worktree, command, baseSha, where: { project: projectName(spec.root) } }))
                          )(path, setupCommand, head),
                      (s) =>
                        s.kind === "failed"
                          ? { state: "failed", detail: s.reason }
                          : s.kind === "none"
                            ? { state: "skipped", detail: "No worktree setup command is set." }
                            : { state: "passed" },
                    );
              const ready = modules.kind !== "failed" && setup !== null && setup.kind !== "failed";
              const resolved = resolveChecks(
                spec.checks,
                [],
                (rel) => existsSync(join(path, rel)),
                head,
                unitTestSourceAt(spec.profile, path),
              );
              if (resolved.length === 0) {
                yield* step("check", "Merge checks", Effect.void, () => ({
                  state: "skipped",
                  detail: "No merge check is set.",
                }));
              }
              const pinned = ready
                ? yield* Effect.promise(() =>
                    (spec.pinnedEnv ?? ((root, tree) => defaultPinnedCheckEnv(root, tree, { project: projectName(root) })))(spec.root, path).catch(() => null),
                  )
                : null;
              for (const check of resolved) {
                if (check.skip !== undefined) {
                  yield* step("check", check.label, Effect.void, () => ({
                    state: "skipped",
                    detail: check.skip,
                  }));
                  continue;
                }
                if (!ready) {
                  yield* step("check", check.label, Effect.void, () => ({
                    state: "skipped",
                    detail: "The worktree is not ready.",
                  }));
                  continue;
                }
                if (pinned !== null && !pinned.ok) {
                  yield* step("check", check.label, Effect.void, () => ({
                    state: "failed",
                    detail: pinned.reason,
                  }));
                  continue;
                }
                const cwd = check.dir === "" ? path : join(path, check.dir);
                yield* step(
                  "check",
                  check.label,
                  Effect.gen(function* () {
                    const policy = yield* spec.sandbox(path);
                    if (policy === undefined) return { kind: "no-sandbox" as const };
                    const run =
                      spec.runCheck ??
                      ((s) => runCheck({ ...s, timeoutMs: DRY_RUN_CHECK_TIMEOUT_MS }));
                    const outcome = yield* run({
                      cwd,
                      command: check.command,
                      sandbox: policy,
                      env: { ...checkCacheEnv(path), ...(pinned?.ok === true ? pinned.env : {}) },
                    });
                    return { kind: "ran" as const, outcome };
                  }),
                  (r) =>
                    r.kind === "no-sandbox"
                      ? { state: "failed", detail: "The check sandbox is unavailable." }
                      : r.outcome.kind === "passed"
                        ? { state: "passed" }
                        : { state: "failed", detail: failedDetail(r.outcome) },
                );
              }
            });
          },
          (made) => (made.kind === "made" ? removeMade(made.w.path, made.w.branch) : Effect.void),
        );
        yield* Queue.offer(queue, { kind: "done", ok });
        yield* Queue.end(queue);
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.gen(function* () {
                yield* Queue.offer(queue, { kind: "done", ok: false });
                yield* Queue.end(queue);
              }),
        ),
      ),
    { bufferSize: 256 },
  );

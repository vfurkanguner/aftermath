import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  type RunnerBranch,
  type RunnerRefusal,
  RunnerRunBegin,
  type RunnerRunEvent,
  type RunnerRunStatus,
} from "@aftermath/contracts";
import { Effect, Fiber, Option, Schema } from "effect";
import type { Applied, Captured, MoveGitRefused } from "../git/move.js";

/*
 * Runner runs (AFT-630), the runner's side: what this machine does when the Mac that owns a card
 * sends it one of the card's runs. The branch arrives as a bundle and becomes a worktree of this
 * machine's own checkout of the repository (on a branch of the run's own, so a card's runs never
 * collide here); the turn runs there under this machine's agent sandbox with its own signed-in
 * account; its lines are kept for the Mac to read; at the end the worktree is captured back into a
 * bundle the Mac fetches. The run and its worktree stay until the Mac says `done` (or a sweep, a
 * day later), so a Mac that lost the link can still take the work back.
 */

export interface RunnerTurn {
  readonly worktreePath: string;
  readonly prompt: string;
  readonly title: string;
  readonly cardKey: string;
  readonly column: "implement" | "review";
  readonly sandboxed: boolean;
  /** A line of the turn (text, tool use, status) for the Mac to mirror. */
  readonly emit: (kind: RunnerRunEvent["kind"], text: string) => void;
}

export interface RunnerHostDeps {
  readonly dataDir: string;
  /** This machine's checkout of the repository; none: refused `no-checkout`. */
  readonly findCheckout: (repo: RunnerRunBegin["repo"]) => Effect.Effect<Option.Option<{ readonly root: string }>>;
  /** An agent account is signed in here (credentials never cross machines). */
  readonly hasAccount: () => Effect.Effect<boolean>;
  /** This machine's agent sandbox can run (seatbelt on macOS, bubblewrap on Linux). */
  readonly sandboxWorks: () => boolean;
  readonly maxRuns: () => number;
  readonly hasCommit: (root: string, sha: string) => Effect.Effect<boolean>;
  readonly apply: (p: { readonly root: string; readonly slug: string; readonly branch: RunnerBranch; readonly bundleFile: string | null }) => Effect.Effect<Applied, MoveGitRefused>;
  readonly capture: (p: { readonly root: string; readonly worktreePath: string; readonly slug: string; readonly baseSha: string; readonly staging: string; readonly runId: string }) => Effect.Effect<Captured, MoveGitRefused>;
  readonly removeWorktree: (root: string, applied: Applied) => Effect.Effect<void>;
  /** Runs the turn to its end (the runner's own chat and agent). */
  readonly runTurn: (turn: RunnerTurn) => Effect.Effect<{ readonly outcome: "completed" | "failed" | "interrupted"; readonly message: string | null }>;
  readonly now?: () => number;
}

export interface RouteAnswer {
  readonly status: number;
  readonly body?: unknown;
  readonly file?: string;
}

interface HostRun {
  readonly begin: RunnerRunBegin;
  readonly root: string;
  readonly staging: string;
  readonly slug: string;
  bundleFile: string | null;
  state: RunnerRunStatus["state"];
  outcome: RunnerRunStatus["outcome"];
  message: string | null;
  events: RunnerRunEvent[];
  applied: Applied | null;
  result: RunnerBranch | null;
  resultFile: string | null;
  fiber: Fiber.Fiber<void> | null;
  readonly createdAt: number;
}

/** Lines kept per run (the Mac reads them as they come; the oldest go first past this). */
const EVENTS_MAX = 5_000;
/** A run nobody took back for this long is swept. */
export const RUNNER_RUN_STALE_MS = 24 * 60 * 60_000;

const decodeBegin = Schema.decodeUnknownOption(RunnerRunBegin);
const refuse = (reason: RunnerRefusal): RouteAnswer => ({ status: 409, body: { reason } });
const NOT_FOUND: RouteAnswer = { status: 404, body: { error: "not-found" } };

export const makeRunnerHost = (deps: RunnerHostDeps) => {
  const now = deps.now ?? Date.now;
  const runs = new Map<string, HostRun>();
  const live = () => [...runs.values()].filter((r) => r.state !== "ended").length;

  const statusOf = (r: HostRun, after: number): RunnerRunStatus => ({
    runId: r.begin.runId,
    state: r.state,
    outcome: r.outcome,
    message: r.message,
    events: r.events.filter((e) => e.seq > after),
    result: r.result,
  });

  const end = (r: HostRun, outcome: "completed" | "failed" | "interrupted", message: string | null) =>
    Effect.gen(function* () {
      // The branch as the turn left it, whatever the outcome: the work so far always goes back.
      if (r.applied !== null) {
        const cap = yield* deps
          .capture({ root: r.root, worktreePath: r.applied.path, slug: r.slug, baseSha: r.begin.branch.baseSha, staging: r.staging, runId: r.begin.runId })
          .pipe(Effect.result);
        if (cap._tag === "Success") {
          r.result = { baseSha: cap.success.baseSha, tipSha: cap.success.tipSha, wipSha: cap.success.wipSha, hasBundle: cap.success.bundleFile !== null };
          r.resultFile = cap.success.bundleFile;
        } else if (outcome === "completed") {
          outcome = "failed";
          message = `The runner could not capture the worktree (${cap.failure.reason})`;
        }
      }
      r.outcome = outcome;
      r.message = message;
      r.state = "ended";
    });

  const begin = (body: unknown): Effect.Effect<RouteAnswer> =>
    Effect.gen(function* () {
      const decoded = decodeBegin(body);
      if (Option.isNone(decoded)) return { status: 400, body: { error: "bad-request" } };
      const b = decoded.value;
      const existing = runs.get(b.runId);
      if (existing !== undefined) return { status: 200, body: statusOf(existing, 0) };
      if (!(yield* deps.hasAccount())) return refuse("no-account");
      if (b.sandboxed && !deps.sandboxWorks()) return refuse("sandbox-unavailable");
      if (live() >= deps.maxRuns()) return refuse("busy");
      const checkout = yield* deps.findCheckout(b.repo);
      if (Option.isNone(checkout)) return refuse("no-checkout");
      if (!(yield* deps.hasCommit(checkout.value.root, b.branch.baseSha))) return refuse("missing-base");
      const staging = join(deps.dataDir, "runner-runs", b.runId);
      yield* Effect.promise(() => mkdir(staging, { recursive: true }));
      runs.set(b.runId, {
        begin: b,
        root: checkout.value.root,
        staging,
        // Its own branch here: `aftermath/rr-<run>` (a card's earlier run may still be kept).
        slug: `rr-${b.runId.toLowerCase()}`,
        bundleFile: null,
        state: "receiving",
        outcome: null,
        message: null,
        events: [],
        applied: null,
        result: null,
        resultFile: null,
        fiber: null,
        createdAt: now(),
      });
      return { status: 200, body: { ok: true } };
    });

  const putBundle = (runId: string, body: Readable): Effect.Effect<RouteAnswer> =>
    Effect.gen(function* () {
      const r = runs.get(runId);
      if (r === undefined) return NOT_FOUND;
      if (r.state !== "receiving") return refuse("refused");
      const file = join(r.staging, "in.bundle");
      const ok = yield* Effect.promise(() => pipeline(body, createWriteStream(file)).then(() => true, () => false));
      if (!ok) return { status: 500, body: { error: "write" } };
      r.bundleFile = file;
      return { status: 200, body: { ok: true } };
    });

  const start = (runId: string): Effect.Effect<RouteAnswer> =>
    Effect.gen(function* () {
      const r = runs.get(runId);
      if (r === undefined) return NOT_FOUND;
      if (r.state !== "receiving") return { status: 200, body: { ok: true } };
      if (r.begin.branch.hasBundle && r.bundleFile === null) return refuse("refused");
      const applied = yield* deps.apply({ root: r.root, slug: r.slug, branch: r.begin.branch, bundleFile: r.bundleFile }).pipe(Effect.result);
      if (applied._tag === "Failure") return refuse(applied.failure.reason === "missing-base" ? "missing-base" : "refused");
      r.applied = applied.success;
      r.state = "running";
      let seq = 0;
      const emit = (kind: RunnerRunEvent["kind"], text: string) => {
        seq += 1;
        r.events.push({ seq, at: now(), kind, text });
        if (r.events.length > EVENTS_MAX) r.events.splice(0, r.events.length - EVENTS_MAX);
      };
      const turn = deps
        .runTurn({ worktreePath: applied.success.path, prompt: r.begin.prompt, title: r.begin.title, cardKey: r.begin.cardKey, column: r.begin.column, sandboxed: r.begin.sandboxed, emit })
        .pipe(
          Effect.catchCause(() => Effect.succeed({ outcome: "failed" as const, message: "The runner's turn failed to run" })),
          Effect.flatMap((t) => end(r, t.outcome, t.message)),
        );
      r.fiber = yield* Effect.forkDetach(turn);
      return { status: 200, body: { ok: true } };
    });

  const status = (runId: string, after: number): Effect.Effect<RouteAnswer> =>
    Effect.sync(() => {
      const r = runs.get(runId);
      return r === undefined ? NOT_FOUND : { status: 200, body: statusOf(r, Number.isFinite(after) ? after : 0) };
    });

  const result = (runId: string): Effect.Effect<RouteAnswer> =>
    Effect.sync(() => {
      const r = runs.get(runId);
      if (r === undefined || r.state !== "ended" || r.resultFile === null) return NOT_FOUND;
      return { status: 200, file: r.resultFile };
    });

  const drop = (r: HostRun) =>
    Effect.gen(function* () {
      if (r.fiber !== null && r.state !== "ended") yield* Fiber.interrupt(r.fiber);
      if (r.applied !== null) yield* deps.removeWorktree(r.root, r.applied);
      yield* Effect.promise(() => rm(r.staging, { recursive: true, force: true }));
      runs.delete(r.begin.runId);
    });

  /** The Mac took the branch back (or gave the run up): the worktree and staging go. */
  const done = (runId: string): Effect.Effect<RouteAnswer> =>
    Effect.gen(function* () {
      const r = runs.get(runId);
      if (r === undefined) return { status: 200, body: { ok: true } };
      yield* drop(r);
      return { status: 200, body: { ok: true } };
    });

  /** Stops a running turn (the Mac's Stop); its work so far is still captured for the Mac. */
  const cancel = (runId: string): Effect.Effect<RouteAnswer> =>
    Effect.gen(function* () {
      const r = runs.get(runId);
      if (r === undefined) return NOT_FOUND;
      if (r.state === "running" && r.fiber !== null) {
        yield* Fiber.interrupt(r.fiber);
        yield* end(r, "interrupted", "Stopped by the Mac that owns the card");
      }
      return { status: 200, body: statusOf(r, 0) };
    });

  /** Runs nobody took back for a day (their Mac never came back). */
  const sweep = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (const r of [...runs.values()]) if (now() - r.createdAt > RUNNER_RUN_STALE_MS) yield* drop(r);
    });

  return { begin, putBundle, start, status, result, done, cancel, sweep, runningCount: live };
};

export type RunnerHost = ReturnType<typeof makeRunnerHost>;

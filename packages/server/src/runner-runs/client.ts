import { createWriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  RUNNER_REFUSALS,
  RUNNER_RUN_COPY,
  RUNNER_RUN_PATH,
  type RunnerBranch,
  type RunnerRefusal,
  type RunnerRunBegin,
  type RunnerRunEvent,
  RunnerRunStatus,
  runnerLostText,
  runnerRefusalText,
  type TurnToolResult,
} from "@aftermath/contracts";
import { Effect, Schema } from "effect";
import type { Captured, MoveGitRefused } from "../git/move.js";
import type { PeerHttp } from "../thread-move/client.js";

/*
 * Runner runs (AFT-630), this Mac's side: one card run on a runner. Capture the card's branch,
 * hand it over with the turn's prompt, mirror the runner's turn as it runs, then take the branch
 * back into the card's worktree. The card, its board and its account stay here; the runner uses
 * its own signed-in account and its own agent sandbox. A runner that cannot be reached for
 * `lostAfterMs` is lost: a harness failure, with the card's worktree left exactly as it was sent
 * (nothing is ever reset here) and the runner keeping its copy: the board records the run and takes
 * it back before the card's next run, once the runner is reachable (`recoverFromRunner`). A review
 * never changes the card's branch: whatever its turn left on the runner is not taken back.
 */

export type RunnerRunOutcome =
  | {
      readonly _tag: "ended";
      readonly outcome: "completed" | "failed" | "interrupted";
      readonly message: string | null;
      /** Whether the card's worktree changed when the branch came back. */
      readonly changed: boolean;
    }
  | { readonly _tag: "refused"; readonly reason: RunnerRefusal; readonly text: string }
  /** `runId`/`sent`: what the runner may still hold (null: nothing to take back). */
  | { readonly _tag: "lost"; readonly text: string; readonly runId: string | null; readonly sent: RunnerBranch | null }
  | { readonly _tag: "return-failed"; readonly text: string };

/** What taking a run's branch back needs (a run, or a later recovery). */
export interface RunnerTakeBackDeps {
  readonly machineName: string;
  /** The HTTP to the runner once its link is online; null: offline now. */
  readonly peer: () => Effect.Effect<PeerHttp | null>;
  /** The runner's result into the card's worktree (`returnToWorktree`). */
  readonly returnBack: (p: { readonly sent: RunnerBranch; readonly result: RunnerBranch; readonly bundleFile: string | null; readonly staging: string }) => Effect.Effect<{ readonly changed: boolean }, MoveGitRefused>;
  readonly staging: string;
  /** A review's run: its result is never taken back (a reviewer does not change what it reviews). */
  readonly readOnly?: boolean;
}

export interface RunnerRunDeps extends RunnerTakeBackDeps {
  /** The card's worktree into `staging` (`captureWorktree`). */
  readonly capture: (staging: string) => Effect.Effect<Captured, MoveGitRefused>;
  /** A relayed board tool call, run here for the card's run. */
  readonly callTool: (server: string, name: string, input: Readonly<Record<string, unknown>>) => Effect.Effect<TurnToolResult>;
  /** The runner's turn, as it comes (mirrored into the card's thread here). */
  readonly onEvents: (events: readonly RunnerRunEvent[]) => Effect.Effect<void>;
  readonly now?: () => number;
  readonly pollMs?: number;
  readonly lostAfterMs?: number;
}

export const RUNNER_POLL_MS = 1_000;
/** Unreachable this long during a run: the runner is lost. */
export const RUNNER_LOST_AFTER_MS = 5 * 60_000;

const decodeStatus = Schema.decodeUnknownOption(RunnerRunStatus);
const isRefusal = (v: unknown): v is RunnerRefusal => typeof v === "string" && (RUNNER_REFUSALS as readonly string[]).includes(v);
const reasonOf = (body: unknown): RunnerRefusal => {
  const r = typeof body === "object" && body !== null ? (body as { reason?: unknown }).reason : undefined;
  return isRefusal(r) ? r : "refused";
};

class Unreachable {
  readonly _tag = "Unreachable";
}

/** One request over a fresh-or-held link; Unreachable when offline or the transport failed. */
const call = <A>(deps: RunnerTakeBackDeps, f: (peer: PeerHttp) => Promise<A>): Effect.Effect<A, Unreachable> =>
  Effect.gen(function* () {
    const peer = yield* deps.peer();
    if (peer === null) return yield* Effect.fail(new Unreachable());
    return yield* Effect.tryPromise({ try: () => f(peer), catch: () => new Unreachable() }).pipe(Effect.ensuring(Effect.sync(() => peer.release())));
  });

export const runOnRunner = (deps: RunnerRunDeps, begin: Omit<RunnerRunBegin, "branch">): Effect.Effect<RunnerRunOutcome> =>
  Effect.gen(function* () {
    const now = deps.now ?? Date.now;
    const pollMs = deps.pollMs ?? RUNNER_POLL_MS;
    const lostAfterMs = deps.lostAfterMs ?? RUNNER_LOST_AFTER_MS;
    const base = `${RUNNER_RUN_PATH}/${begin.runId}`;

    const captured = yield* deps.capture(deps.staging).pipe(Effect.result);
    if (captured._tag === "Failure") return { _tag: "return-failed", text: `This card's worktree could not be captured for ${deps.machineName} (${captured.failure.reason}).` } as const;
    const sent: RunnerBranch = {
      baseSha: captured.success.baseSha,
      tipSha: captured.success.tipSha,
      wipSha: captured.success.wipSha,
      hasBundle: captured.success.bundleFile !== null,
    };
    // Lost before the runner took the branch: nothing of this run is there. After: it may hold work.
    const lostEarly: RunnerRunOutcome = { _tag: "lost", text: runnerLostText(deps.machineName, begin.runId), runId: null, sent: null };
    const lost: RunnerRunOutcome = { _tag: "lost", text: runnerLostText(deps.machineName, begin.runId), runId: begin.runId, sent };

    // Retries a request while the runner is unreachable, up to `lostAfterMs` since it was last reached.
    let lastReached = now();
    const reach = <A>(f: (peer: PeerHttp) => Promise<A>): Effect.Effect<A | null> =>
      Effect.gen(function* () {
        for (;;) {
          const r = yield* call(deps, f).pipe(Effect.result);
          if (r._tag === "Success") {
            lastReached = now();
            return r.success;
          }
          if (now() - lastReached >= lostAfterMs) return null;
          yield* Effect.sleep(`${pollMs} millis`);
        }
      });

    const begun = yield* reach((p) => p.json("POST", `${RUNNER_RUN_PATH}/begin`, { ...begin, branch: sent }));
    if (begun === null) return lostEarly;
    if (begun.status === 409) {
      const reason = reasonOf(begun.body);
      return { _tag: "refused", reason, text: runnerRefusalText(reason, deps.machineName) } as const;
    }
    if (begun.status !== 200) return { _tag: "refused", reason: "refused", text: runnerRefusalText("refused", deps.machineName) } as const;

    const bundleFile = captured.success.bundleFile;
    if (bundleFile !== null) {
      const size = yield* Effect.promise(() => stat(bundleFile).then((s) => s.size));
      const up = yield* reach((p) => p.upload(`${base}/bundle`, bundleFile, 0, size));
      if (up === null) return lostEarly;
      if (up.status === 409) {
        const reason = reasonOf(up.body);
        return { _tag: "refused", reason, text: runnerRefusalText(reason, deps.machineName) } as const;
      }
      if (up.status !== 200) return { _tag: "refused", reason: "refused", text: runnerRefusalText("refused", deps.machineName) } as const;
    }
    const started = yield* reach((p) => p.json("POST", `${base}/start`));
    if (started === null) return lost;
    if (started.status !== 200) {
      const reason = reasonOf(started.body);
      return { _tag: "refused", reason, text: runnerRefusalText(reason, deps.machineName) } as const;
    }

    // The turn: its events mirrored here until it ends.
    let after = 0;
    let ended: RunnerRunStatus | null = null;
    const answered = new Set<string>();
    while (ended === null) {
      const got = yield* reach((p) => p.json("GET", `${base}?after=${after}`));
      if (got === null) return lost;
      const status = got.status === 200 ? decodeStatus(got.body) : undefined;
      if (status === undefined || status._tag === "None") {
        // The runner forgot the run (it restarted without it): nothing to take back.
        if (got.status === 404) return lostEarly;
      } else {
        const events = status.value.events.filter((e) => e.seq > after);
        if (events.length > 0) {
          yield* deps.onEvents(events);
          after = events[events.length - 1]?.seq ?? after;
        }
        for (const c of status.value.toolCalls) {
          if (answered.has(c.callId)) continue;
          const res = yield* deps.callTool(c.server, c.name, c.input);
          const posted = yield* reach((p) => p.json("POST", `${base}/tool/${c.callId}`, res));
          if (posted === null) return lost;
          answered.add(c.callId);
        }
        if (status.value.state === "ended") ended = status.value;
      }
      if (ended === null) yield* Effect.sleep(`${pollMs} millis`);
    }

    return yield* takeBack(deps, begin.runId, sent, ended, reach, lost);
  });

/** The run's branch from the runner into the card's worktree (a review's: never), then `done` there. */
const takeBack = (
  deps: RunnerTakeBackDeps,
  runId: string,
  sent: RunnerBranch,
  ended: RunnerRunStatus,
  reach: <A>(f: (peer: PeerHttp) => Promise<A>) => Effect.Effect<A | null>,
  lost: RunnerRunOutcome,
): Effect.Effect<RunnerRunOutcome> =>
  Effect.gen(function* () {
    const base = `${RUNNER_RUN_PATH}/${runId}`;
    let changed = false;
    if (deps.readOnly !== true) {
      // A result the runner has but cannot hand over now stays there (lost: taken back later).
      const result = ended.result ?? sent;
      let resultFile: string | null = null;
      if (ended.result !== null && ended.result.hasBundle) {
        const file = join(deps.staging, "result.bundle");
        const code = yield* reach((p) => p.download(`${base}/result`, (res) => pipeline(res, createWriteStream(file))));
        if (code !== 200) return lost;
        resultFile = file;
      }
      const back = yield* deps.returnBack({ sent, result, bundleFile: resultFile, staging: deps.staging }).pipe(Effect.result);
      if (back._tag === "Failure") {
        const text =
          back.failure.reason === "branch-conflict"
            ? RUNNER_RUN_COPY.returnConflict.replaceAll("{machine}", deps.machineName)
            : `The branch ${deps.machineName} handed back could not be applied here (${back.failure.reason}).`;
        return { _tag: "return-failed", text } as const;
      }
      changed = back.success.changed;
    }
    // Taken back: the runner may drop its copy.
    yield* call(deps, (p) => p.json("POST", `${base}/done`)).pipe(Effect.ignore);
    return { _tag: "ended", outcome: ended.outcome ?? "failed", message: ended.message, changed } as const;
  });

export type RecoverOutcome =
  /** The runner is not reachable now: try again later. */
  | { readonly _tag: "offline" }
  /** The runner no longer has the run (nothing to take back). */
  | { readonly _tag: "gone" }
  | RunnerRunOutcome;

/**
 * A run lost earlier: its work taken back from the runner now. A turn still running there is
 * stopped first (its work so far is captured), then its branch comes back as at a run's end.
 */
export const recoverFromRunner = (deps: RunnerTakeBackDeps & { readonly pollMs?: number }, runId: string, sent: RunnerBranch): Effect.Effect<RecoverOutcome> =>
  Effect.gen(function* () {
    const base = `${RUNNER_RUN_PATH}/${runId}`;
    const pollMs = deps.pollMs ?? RUNNER_POLL_MS;
    const once = <A>(f: (peer: PeerHttp) => Promise<A>): Effect.Effect<A | null> => call(deps, f).pipe(Effect.orElseSucceed(() => null));
    const statusNow = Effect.gen(function* () {
      const got = yield* once((p) => p.json("GET", `${base}?after=${Number.MAX_SAFE_INTEGER}`));
      if (got === null) return "offline" as const;
      if (got.status === 404) return "gone" as const;
      const status = got.status === 200 ? decodeStatus(got.body) : undefined;
      return status === undefined || status._tag === "None" ? ("offline" as const) : status.value;
    });
    let status = yield* statusNow;
    if (status !== "offline" && status !== "gone" && status.state !== "ended") {
      yield* once((p) => p.json("POST", `${base}/cancel`));
      for (let i = 0; i < 600 && status !== "offline" && status !== "gone" && status.state !== "ended"; i++) {
        yield* Effect.sleep(`${pollMs} millis`);
        status = yield* statusNow;
      }
    }
    if (status === "offline") return { _tag: "offline" } as const;
    if (status === "gone") return { _tag: "gone" } as const;
    if (status.state !== "ended") return { _tag: "offline" } as const;
    const lost: RunnerRunOutcome = { _tag: "lost", text: runnerLostText(deps.machineName, runId), runId, sent };
    return yield* takeBack(deps, runId, sent, status, once, lost);
  });

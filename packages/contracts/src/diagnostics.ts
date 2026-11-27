import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { NonNegativeInt } from "./domain.js";
import { NotFound } from "./errors.js";

/*
 * Test-only probes. Browser-safe: Schema and RPC definitions only. Diagnostics carry
 * counts, sizes, timings and states only: never an id, a path, a title, text or a payload.
 */

/** `"1"` turns the server's `GetDiagnostics` on; ignored (and stripped) in a packaged app. */
export const DIAGNOSTICS_ENV = "AFTERMATH_TEST_DIAGNOSTICS";
/** Samples kept per timing ring; older samples are overwritten in a circle. */
export const DIAGNOSTICS_RING = 1024;

/** Computed over the last `DIAGNOSTICS_RING` samples; all zero when there are none. */
export const Timing = Schema.Struct({
  count: NonNegativeInt,
  p50Ms: Schema.Number,
  p95Ms: Schema.Number,
  maxMs: Schema.Number,
});
export type Timing = typeof Timing.Type;

export const ServerDiagnostics = Schema.Struct({
  hub: Schema.Struct({
    entries: NonNegativeInt,
    subscribers: NonNegativeInt,
    writers: NonNegativeInt,
    statuses: NonNegativeInt,
  }),
  turns: NonNegativeInt,
  approvals: Schema.Struct({ pending: NonNegativeInt, openTurns: NonNegativeInt }),
  grants: NonNegativeInt,
  uploads: NonNegativeInt,
  appends: Timing,
  replays: Schema.Struct({
    timing: Timing,
    lastRows: NonNegativeInt,
    lastEvents: NonNegativeInt,
  }),
  sqlite: Schema.Struct({ journalMode: Schema.String, synchronous: Schema.Int }),
  /** Bytes, from `process.memoryUsage()`. */
  memory: Schema.Struct({
    rss: Schema.Number,
    heapUsed: Schema.Number,
    heapTotal: Schema.Number,
    external: Schema.Number,
    arrayBuffers: Schema.Number,
  }),
  gcRan: Schema.Boolean,
});
export type ServerDiagnostics = typeof ServerDiagnostics.Type;

export const DiagnosticsRpcs = RpcGroup.make(
  /** `NotFound({ what: "diagnostics" })` unless the server was started with `DIAGNOSTICS_ENV`. */
  Rpc.make("GetDiagnostics", {
    payload: { gc: Schema.Boolean },
    success: ServerDiagnostics,
    error: NotFound,
  }),
);

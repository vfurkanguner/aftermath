import { Schema } from "effect";
import type { CardRunKind } from "./board.js";
import { AgentId } from "./domain.js";
import { type ColumnPlacement, type PlacementCandidate, type PlacementColumn, qualifyMachines } from "./runner-machines.js";

/*
 * Runner runs (AFT-630): a card's Implement, fix and Review runs can run on a runner machine (a
 * paired Mac or Linux host). This Mac keeps the card and its board; the runner gets the card's
 * branch (commits past the base and uncommitted work, as a git bundle), runs the turn under its own
 * agent sandbox with its own signed-in account (no credential ever crosses), and hands the branch
 * back the same way. This file: the protocol both sides speak and the pure choice of where a run
 * goes. Browser-safe: Schema, constants and pure functions only.
 */

// ---------------------------------------------------------------- where a run goes

/** The placement column a run kind belongs to; null: it always runs here (e2e set-up, tests). */
export const placementColumnForRun = (kind: CardRunKind): PlacementColumn | null => {
  switch (kind) {
    case "review":
      return "review";
    // A first run's prompt is the whole task, a fix's the findings (with the card's task and its
    // progress note): both stand on their own, so they may run on a runner.
    case "first":
    case "fix":
      return "implement";
    // These continue the card thread's conversation (its agent session lives here): always here.
    case "continue":
    case "resume":
    case "reply":
      return null;
    case "test":
    case "setup":
      return null;
  }
};

export type RunPlace =
  | { readonly where: "local" }
  | { readonly where: "runner"; readonly machineId: string; readonly name: string }
  /** No machine qualifies now: the run waits (the reasons per machine, ready to show). */
  | { readonly where: "wait"; readonly reasons: readonly string[] };

/**
 * Where a run of `column` goes now. The default (`this-mac`) never leaves this Mac. Otherwise a
 * qualifying runner is preferred (taking load off this Mac is the point), the one with the most
 * free test slots first (its own tests and `board_run_e2e` calls run there), then by name; this
 * Mac only when no runner qualifies and it does. `busy`: machines already running a card run that
 * this Mac sent (one at a time per runner unless it has more free slots).
 */
export const pickRunPlace = (
  placement: ColumnPlacement,
  candidates: readonly PlacementCandidate[],
  busy: ReadonlyMap<string, number> = new Map(),
): RunPlace => {
  if (placement.scope === "this-mac") return { where: "local" };
  const qualified = qualifyMachines(placement, candidates);
  const ok = new Set(qualified.filter((q) => q.qualifies).map((q) => q.machineId));
  const freeOf = (m: PlacementCandidate) => (m.capabilities?.testSlots?.free ?? 1) - (busy.get(m.id) ?? 0);
  const runners = candidates
    .filter((m) => !m.isThisMac && ok.has(m.id) && freeOf(m) > 0)
    .sort((a, b) => freeOf(b) - freeOf(a) || a.name.localeCompare(b.name));
  const first = runners[0];
  if (first !== undefined) return { where: "runner", machineId: first.id, name: first.name };
  if (candidates.some((m) => m.isThisMac && ok.has(m.id))) return { where: "local" };
  const reasons = qualified.flatMap((q) =>
    q.qualifies ? [`${q.name}: ${RUNNER_RUN_COPY.allBusy}`] : [`${q.name}: ${q.reasons.join("; ")}`],
  );
  return { where: "wait", reasons: reasons.length > 0 ? reasons : [RUNNER_RUN_COPY.noMachines] };
};

// ---------------------------------------------------------------- protocol

/** `/runner-run/...` on the runner, signed by this Mac's device key (owner devices only). */
export const RUNNER_RUN_PATH = "/runner-run";
export const RUNNER_RUN_ID = /^[A-Za-z0-9-]{8,64}$/;

/** Why a runner refuses a run (`409 { reason }`). */
export const RUNNER_REFUSALS = [
  /** No agent account is signed in on the runner (credentials never cross: sign in there). */
  "no-account",
  /** The runner has no checkout of this repository. */
  "no-checkout",
  /** The runner's checkout lacks the card's base commit (pull there). */
  "missing-base",
  /** The runner's agent sandbox cannot run (Linux: bubblewrap missing or user namespaces refused). */
  "sandbox-unavailable",
  /** The runner already runs as many card runs as it has slots. */
  "busy",
  "refused",
] as const;
export const RunnerRefusal = Schema.Literals(RUNNER_REFUSALS);
export type RunnerRefusal = typeof RunnerRefusal.Type;

/** The branch as one side captured it (a git bundle of commits past `baseSha` and the WIP commit). */
export const RunnerBranch = Schema.Struct({
  baseSha: Schema.String,
  tipSha: Schema.String,
  wipSha: Schema.NullOr(Schema.String),
  /** Whether a bundle goes with it (false: nothing past the base). */
  hasBundle: Schema.Boolean,
});
export type RunnerBranch = typeof RunnerBranch.Type;

/** A board tool the turn gets on the runner; its calls are relayed to this Mac, which runs them for the card's run. */
export const RunnerRunTool = Schema.Struct({
  server: Schema.String.check(Schema.isMaxLength(64)),
  name: Schema.String.check(Schema.isMaxLength(128)),
  description: Schema.String,
  params: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      description: Schema.String,
      required: Schema.Boolean,
      values: Schema.optionalKey(Schema.Array(Schema.String)),
      type: Schema.optionalKey(Schema.Literals(["string", "number"])),
    }),
  ),
});
export type RunnerRunTool = typeof RunnerRunTool.Type;

/** A relayed tool call waiting for this Mac's answer (`POST /runner-run/<id>/tool/<callId>`). */
export const RunnerToolCall = Schema.Struct({
  callId: Schema.String,
  server: Schema.String,
  name: Schema.String,
  input: Schema.Record(Schema.String, Schema.Unknown),
});
export type RunnerToolCall = typeof RunnerToolCall.Type;

export const RunnerToolAnswer = Schema.Struct({
  text: Schema.String,
  isError: Schema.Boolean,
  image: Schema.optionalKey(Schema.Struct({ data: Schema.String, mimeType: Schema.Literal("image/png") })),
});
export type RunnerToolAnswer = typeof RunnerToolAnswer.Type;

/** How long a relayed tool call waits for this Mac before the agent gets an error. */
export const RUNNER_TOOL_TIMEOUT_MS = 10 * 60_000;

export const RunnerRunBegin = Schema.Struct({
  runId: Schema.String.check(Schema.isPattern(RUNNER_RUN_ID)),
  column: Schema.Literals(["implement", "review"]),
  cardKey: Schema.String.check(Schema.isMaxLength(64)),
  title: Schema.String.check(Schema.isMaxLength(500)),
  /** How the runner finds its checkout (as a thread move does). */
  repo: Schema.Struct({ name: Schema.String, rootCommits: Schema.Array(Schema.String), originUrl: Schema.NullOr(Schema.String) }),
  /** The card branch's slug (`aftermath/<slug>`). */
  slug: Schema.String.check(Schema.isMaxLength(200)),
  branch: RunnerBranch,
  /** The turn's whole prompt, as this Mac would send it. */
  prompt: Schema.String.check(Schema.isMaxLength(2_000_000)),
  /**
   * Whether the card thread is sandboxed on its Mac (informational: a runner always runs the turn in
   * its own platform sandbox, seatbelt or bubblewrap, and refuses `sandbox-unavailable` without one).
   */
  sandboxed: Schema.Boolean,
  /** The board tools the card's turn gets (relayed: they run here, for this card's run). */
  tools: Schema.Array(RunnerRunTool).check(Schema.isMaxLength(200)),
  /** The card thread's agent and model (the runner's turn uses them, on its own account). */
  agent: AgentId,
  model: Schema.String.check(Schema.isMaxLength(200)),
  /** The board's instructions for this turn (its column preset), appended to the agent's system prompt there. */
  systemPromptAppend: Schema.NullOr(Schema.String.check(Schema.isMaxLength(200_000))),
  /** Tools the turn may not use there (a review's write tools). */
  disallowedTools: Schema.Array(Schema.String.check(Schema.isMaxLength(200))).check(Schema.isMaxLength(200)),
});
export type RunnerRunBegin = typeof RunnerRunBegin.Type;

export const RUNNER_RUN_STATES = ["receiving", "running", "ended"] as const;
export const RUNNER_RUN_OUTCOMES = ["completed", "failed", "interrupted"] as const;

/** One line of the runner's turn, mirrored into this Mac's card thread as it comes. */
export const RunnerRunEvent = Schema.Struct({
  seq: Schema.Number,
  at: Schema.Number,
  kind: Schema.Literals(["text", "tool", "status"]),
  text: Schema.String,
});
export type RunnerRunEvent = typeof RunnerRunEvent.Type;

/** `GET /runner-run/<id>?after=<seq>`: the run's state and its events past `after`. */
export const RunnerRunStatus = Schema.Struct({
  runId: Schema.String,
  state: Schema.Literals(RUNNER_RUN_STATES),
  outcome: Schema.NullOr(Schema.Literals(RUNNER_RUN_OUTCOMES)),
  message: Schema.NullOr(Schema.String),
  events: Schema.Array(RunnerRunEvent),
  /** The branch as the turn left it, once ended (its bundle at `/runner-run/<id>/result`). */
  result: Schema.NullOr(RunnerBranch),
  /** Board tool calls waiting for this Mac's answer. */
  toolCalls: Schema.Array(RunnerToolCall),
});
export type RunnerRunStatus = typeof RunnerRunStatus.Type;

export const RUNNER_RUN_COPY = {
  noMachines: "No machine is set up to run this column",
  allBusy: "busy with other card runs",
  refusals: {
    "no-account": "No agent account is signed in on {machine}. Sign in there (credentials are never copied between machines).",
    "no-checkout": "{machine} has no checkout of this repository. Add the project there.",
    "missing-base": "{machine}'s checkout lacks this card's base commit. Pull there.",
    "sandbox-unavailable": "{machine}'s agent sandbox cannot run (on Linux: install bubblewrap and allow user namespaces).",
    busy: "{machine} is already running as many card runs as it can.",
    refused: "{machine} refused the run.",
  } satisfies Record<RunnerRefusal, string>,
  lost: "Lost {machine} during the run. The work so far is kept: {machine} keeps it (branch aftermath/rr-{run}), and it comes back to this card before its next run, once {machine} is reachable.",
  returnConflict: "The branch {machine} handed back does not follow this card's branch (it changed here meanwhile).",
} as const;

export const runnerRefusalText = (reason: RunnerRefusal, machine: string): string => RUNNER_RUN_COPY.refusals[reason].replaceAll("{machine}", machine);
export const runnerLostText = (machine: string, runId: string): string => RUNNER_RUN_COPY.lost.replaceAll("{machine}", machine).replaceAll("{run}", runId.toLowerCase());

import {
  BOARD_PRESET_KEY_PREFIX,
  CardInvalid,
  PRESET_KINDS,
  PRESET_MAX_CHARS,
  REVIEW_DISALLOWED_TOOLS,
  type CardRunKind,
  type PresetKind,
} from "@aftermath/contracts";
import { Cause, Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import * as Settings from "../db/settings.js";
import { projectKey } from "./e2e-config.js";
import { IMPLEMENT_SANDBOX_LIMITS } from "./sandbox-limits.js";

/*
 * Kanban agent pipeline: per-column prompt presets. Each is appended to the agent's own system
 * prompt (the card's text stays the user message), stored per project, and an empty value means
 * the shipped default below. The Test preset only adds to `TEST_INSTRUCTIONS` (prompt.ts), which
 * always stays in the test run's user message.
 */

/** The shipped defaults (the spec's "Shipped defaults": content fixed, wording ours). */
export const DEFAULT_PRESETS: Readonly<Record<PresetKind, string>> = {
  implement: [
    "You are working on a board card in its own git worktree. Other cards run in their own worktrees at the same time, so work only inside this one, and keep the change to what the card asks for: the review judges it against the card.",
    // AFT-595: a spec the owner left uncommitted in main never reached the card's worktree.
    "Your worktree starts from the main branch's last commit: files the owner has not committed in their own checkout (new specs, local edits) are not carried into it. When the card names a file you cannot find, it may be one of those: ask the owner with board_ask_owner rather than guess its content.",
    "When you are done, commit your work with a clear commit message, then summarise what changed and how you verified it.",
    // 2026-12-23 (Opus 5.6 checks its own work more than 5.5 did; its guide: say how much checking a
    // task needs): the board's review and Test stage check after the hand-in, so a run stops there.
    "How much to check: the typecheck and the unit tests your change affects, and, when it changes UI or app behaviour, the e2e tests it selects (board_run_e2e). The board's independent review and its Test stage check the rest after you hand in: do not run the whole suite or repeat what they cover.",
    "Before you end your turn, update the card's progress note with board_set_progress (the decisions you made, what is done, what comes next): every later run of this card, after a retry, a restart or a review, starts from it.",
    "When something outside your change keeps you from doing or checking the work (the app or browser cannot launch, an MCP server did not connect, dependencies or a tool are missing, the sandbox blocks it), or the task is unclear or impossible as written, report it with board_report_problem: the owner sees it on the card and in Metrics, where a note alone gets lost.",
    // AFT-565: an agent that must stop for the owner says so, instead of ending with no change.
    "When you must stop for the owner's decision (the card's own rule says to wait for the owner, or a choice only the owner can make blocks the work), ask with board_ask_owner and end your turn: the card waits in In progress with your question in the owner's \"Needs you\", and their answer starts your next run. Never end a run silently with no change: it cannot pass review.",
    // Harness 2026-12-14 and AFT-542: the sandbox's by-design limits, which kept being reported.
    IMPLEMENT_SANDBOX_LIMITS,
  ].join("\n"),
  review: [
    "You are an independent reviewer of this card's change: you did not write it, and the author's claims do not reach you, so judge the change itself.",
    "Look for correctness bugs, regressions, missing tests, and conflicts with the project's conventions (CLAUDE.md).",
    "Approve only if you would merge it yourself. Each finding says what fails and how (a concrete scenario), with file:line where it has one, so the fix run can act on it without asking.",
    "Your verdict goes in with board_submit_review.",
  ].join("\n"),
  test: "Make sure the tests you write cover each of the card's acceptance points.",
};

/**
 * The preset a turn gets: `run` is the turn's live card run (null: an untracked turn, such as the
 * owner's own chat turn), `cardThread` whether the turn is on a card's main thread. A `setup` run,
 * and an untracked turn off any card thread, get none.
 */
export const presetKindFor = (run: CardRunKind | null, cardThread: boolean): PresetKind | null => {
  if (run === null) return cardThread ? "implement" : null;
  switch (run) {
    case "review":
      return "review";
    case "test":
      return "test";
    case "setup":
      return null;
    default:
      return "implement";
  }
};

/** The text a run is sent: the stored preset, or the shipped default when it is (trimmed) empty. */
export const resolvePreset = (kind: PresetKind, stored: string): string => {
  const text = stored.trim();
  return text === "" ? DEFAULT_PRESETS[kind] : text;
};

/**
 * A tracked turn's preset options: the `kind` preset from `stored`, and for a review turn
 * (`review`) its disallowed write tools. A review's restrictions never hang on the read: when it
 * fails the review turn still gets them, with the shipped default preset. Any other turn's failed
 * read stays a failure (the chat service logs it and sends no preset).
 */
export const presetTurnOptions = <E, R>(
  kind: PresetKind,
  review: boolean,
  stored: Effect.Effect<Record<PresetKind, string>, E, R>,
): Effect.Effect<{ readonly systemPromptAppend: string; readonly disallowedTools?: ReadonlyArray<string> }, E, R> =>
  review
    ? stored.pipe(
        Effect.map((s) => s.review),
        Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(""))),
        Effect.map((text) => ({ systemPromptAppend: resolvePreset("review", text), disallowedTools: REVIEW_DISALLOWED_TOOLS })),
      )
    : stored.pipe(Effect.map((s) => ({ systemPromptAppend: resolvePreset(kind, s[kind]) })));

const keyOf = (kind: PresetKind, projectId: string) => projectKey(BOARD_PRESET_KEY_PREFIX[kind], projectId);

/** A project's presets as stored (empty: none stored). Needs the SQL client. */
export const readPresets = (projectId: string) =>
  Effect.gen(function* () {
    const out: Record<PresetKind, string> = { implement: "", review: "", test: "" };
    for (const kind of PRESET_KINDS) {
      out[kind] = Option.getOrElse(yield* Settings.get(keyOf(kind, projectId)), () => "").trim();
    }
    return out;
  });

/** Characters, not UTF-16 units (an emoji counts once). */
const charCount = (text: string) => Array.from(text).length;

/**
 * Writes the given presets, trimmed; an empty one deletes its row (the default applies again).
 * Any value past `PRESET_MAX_CHARS` fails `CardInvalid("preset")` before anything is written.
 */
export const writePresets = (projectId: string, patch: Partial<Record<PresetKind, string>>) =>
  Effect.gen(function* () {
    const entries = PRESET_KINDS.flatMap((kind) => {
      const value = patch[kind];
      return value === undefined ? [] : [[kind, value.trim()] as const];
    });
    if (entries.some(([, value]) => charCount(value) > PRESET_MAX_CHARS)) {
      return yield* Effect.fail(new CardInvalid({ reason: "preset" }));
    }
    // One transaction: a row that fails to write leaves none of the patch written.
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.forEach(
        entries,
        ([kind, value]) =>
          value === "" ? Settings.remove(keyOf(kind, projectId)) : Settings.set(keyOf(kind, projectId), value),
        { discard: true },
      ),
    ).pipe(Effect.orDie);
  });

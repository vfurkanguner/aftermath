import {
  BOARD_PRESET_KEY_PREFIX,
  CardInvalid,
  PRESET_KINDS,
  PRESET_MAX_CHARS,
  type CardRunKind,
  type PresetKind,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import * as Settings from "../db/settings.js";
import { projectKey } from "./e2e-config.js";

/*
 * Kanban agent pipeline: per-column prompt presets. Each is appended to the agent's own system
 * prompt (the card's text stays the user message), stored per project, and an empty value means
 * the shipped default below. The Test preset only adds to `TEST_INSTRUCTIONS` (prompt.ts), which
 * always stays in the test run's user message.
 */

/** The shipped defaults (the spec's "Shipped defaults": content fixed, wording ours). */
export const DEFAULT_PRESETS: Readonly<Record<PresetKind, string>> = {
  implement: [
    "You are working on a board card in its own git worktree. Work only inside this worktree, and keep the change scoped to what the card asks for.",
    "When you are done, commit your work with a clear commit message, then summarise what changed and how you verified it.",
  ].join("\n"),
  review: [
    "You are an independent reviewer of this card's change: you did not write it. Read the full diff before you judge it.",
    "Look for correctness bugs, regressions, missing tests, and conflicts with the project's conventions (CLAUDE.md).",
    "Do not change any file: you may only read and run commands.",
    "Approve only if you would merge it yourself. Every finding needs a file:line and a concrete failure scenario.",
    "Then submit your verdict with board_submit_review.",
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
    for (const [kind, value] of entries) {
      yield* value === "" ? Settings.remove(keyOf(kind, projectId)) : Settings.set(keyOf(kind, projectId), value);
    }
  });

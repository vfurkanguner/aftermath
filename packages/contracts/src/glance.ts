import { Schema } from "effect";

/*
 * What runs on a computer right now, in the few lines a phone's lock screen, Dynamic Island and
 * widgets have room for. Travels sealed only (the push envelope), or over the phone's own connection.
 */

export const GLANCE_VERSION = 1;
/** Threads it names, those that need the owner first. */
export const GLANCE_THREADS_MAX = 5;
export const GLANCE_TITLE_MAX = 60;
export const GLANCE_LINE_MAX = 90;
/** Answers a question may be given from the lock screen: this many, each this short. */
export const GLANCE_CHOICES_MAX = 2;
export const GLANCE_CHOICE_MAX = 18;

export const GLANCE_STATES = ["needs", "working", "failed", "done"] as const;
export const GlanceThread = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  state: Schema.Literals(GLANCE_STATES),
  /** Epoch ms: when it began to work or to wait, or when it ended. */
  since: Schema.Number,
  /** What it waits for, or how it ended; absent while it works. */
  line: Schema.optionalKey(Schema.String),
  /** How far along: its own task list, or the threads it handed work to. */
  step: Schema.optionalKey(Schema.Struct({ done: Schema.Number, of: Schema.Number, unit: Schema.Literals(["step", "thread"]) })),
  /** What can be answered without opening it. `choices`: a question's; else it is allowed or not. */
  ask: Schema.optionalKey(Schema.Struct({ requestId: Schema.String, choices: Schema.optionalKey(Schema.Array(Schema.String)) })),
  /** Files a finished turn changed; absent: none. */
  files: Schema.optionalKey(Schema.Number),
  /** A failed turn that may be tried again. */
  turnId: Schema.optionalKey(Schema.String),
});
export type GlanceThread = typeof GlanceThread.Type;

export const Glance = Schema.Struct({
  v: Schema.Literal(GLANCE_VERSION),
  hostId: Schema.String,
  hostName: Schema.String,
  /** Epoch ms the host made it. */
  at: Schema.Number,
  threads: Schema.Array(GlanceThread),
  /** Every thread that works or needs the owner, the ones not named included. */
  working: Schema.Number,
  needs: Schema.Number,
  /** The phone asked not to be shown some of what runs, which this leaves out. */
  part: Schema.optionalKey(Schema.Boolean),
});
export type Glance = typeof Glance.Type;

/** What a phone wants on its lock screen. */
export const LivePrefs = Schema.Struct({ on: Schema.Boolean, threads: Schema.Boolean, cards: Schema.Boolean });
export type LivePrefs = typeof LivePrefs.Type;
export const LIVE_PREFS_DEFAULT: LivePrefs = { on: true, threads: true, cards: false };

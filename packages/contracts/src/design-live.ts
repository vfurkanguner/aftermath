import { Schema } from "effect";
import { AgentId } from "./domain.js";

/*
 * A design several people have open at once: who they are, where they point and what they took, and
 * which screen an agent is drawing. Held in memory only, for as long as each has it open; a change
 * by any of them is told to all, who read the design again.
 */

/** The most screens one person's word may name, and the furthest a pointer may be. */
export const LIVE_SCREENS_MAX = 100;
const FAR = 1_000_000;
/** How often a pointer is told, and how long an agent's last screen shows. */
export const LIVE_POINT_MS = 60;
export const LIVE_AGENT_MS = 15_000;

const Place = Schema.Number.check(Schema.isBetween({ minimum: -FAR, maximum: FAR }));
/** A place on one of the design's pages, in its own pixels. */
export const DesignPoint = Schema.Struct({ page: Schema.String, x: Place, y: Place });
export type DesignPoint = typeof DesignPoint.Type;

export const DesignPeer = Schema.Struct({
  /** One window of a person, or one chat of an agent. */
  key: Schema.String,
  /** The host's owner, whose name is not told. */
  isOwner: Schema.Boolean,
  /** Null for the owner and for an agent. */
  name: Schema.NullOr(Schema.String),
  agent: Schema.NullOr(AgentId),
  /** Null while the pointer is not on the canvas, and for an agent. */
  at: Schema.NullOr(DesignPoint),
  /** The screens they took, or the ones the agent drew last. */
  screens: Schema.Array(Schema.String),
});
export type DesignPeer = typeof DesignPeer.Type;

export const DesignLiveState = Schema.Struct({
  /** Everyone but who asks. */
  peers: Schema.Array(DesignPeer),
  /** Goes up with each change to the design by anyone; the number itself says nothing. */
  changes: Schema.Number,
  /** How many of them were not made in the window that asks. */
  foreign: Schema.Number,
});
export type DesignLiveState = typeof DesignLiveState.Type;

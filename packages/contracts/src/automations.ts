import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { NonNegativeInt } from "./domain.js";
import { DbError, NotFound } from "./errors.js";
import { ForgePlace } from "./forges.js";

/*
 * Automations that start when something happens: a Slack message, a new issue, a pull request or a
 * webhook call. They are scheduled tasks (`scheduled.ts`) with `trigger: "event"` and an `event`.
 * What came in and what became of it is an arrival.
 */

export const EVENT_KINDS = ["slack", "issue", "pull-request", "webhook"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

/** Whose message or issue starts work. `project`: people with a role in the repository (GitHub). */
export const EVENT_WHO = ["me", "project", "everyone"] as const;
export type EventWho = (typeof EVENT_WHO)[number];
export const PULL_REQUEST_WHEN = ["check-fails", "opened", "changes-requested"] as const;
export type PullRequestWhen = (typeof PULL_REQUEST_WHEN)[number];

/** `owner/name`, on GitHub or where the project's repository lives (GitLab: with every group). */
export const GithubRepoName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+)+$/));

export const EventSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("slack"),
    channelId: Schema.String,
    channelName: Schema.String,
    /** Every new message; otherwise only those that mention Aftermath. */
    every: Schema.Boolean,
    who: Schema.Literals(["me", "everyone"]),
    askFirst: Schema.Boolean,
    /** The account server's hook (set by the server). */
    hookId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("issue"),
    repo: GithubRepoName,
    label: Schema.NullOr(Schema.String),
    who: Schema.Literals(EVENT_WHO),
    askFirst: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("pull-request"),
    repo: GithubRepoName,
    when: Schema.Literals(PULL_REQUEST_WHEN),
    who: Schema.Literals(EVENT_WHO),
    skipDrafts: Schema.Boolean,
    askFirst: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("webhook"), hookId: Schema.String, url: Schema.String }),
]);
export type EventSource = typeof EventSource.Type;

/** One pull request's failed checks start work this many times at most. */
export const PULL_REQUEST_TRIES = 3;

/**
 * Why an automation cannot hear what it waits for. `slack`: signed out there; `access`: the
 * repository cannot be read; `github`: the GitHub CLI is missing or signed out; `place`: nobody is
 * signed in where the repository lives; `account`: this Mac
 * is signed out of Aftermath; `paused`: too many calls at once turned it off; `gone`: its address ended.
 */
export const EVENT_PROBLEMS = ["slack", "access", "github", "place", "account", "paused", "gone"] as const;
export type EventProblem = (typeof EVENT_PROBLEMS)[number];

const repoName = (repo: string): string => repo.split("/").at(-1) ?? repo;
const PULL_REQUEST_WORDS: Readonly<Record<PullRequestWhen, string>> = {
  "check-fails": "when a check fails",
  opened: "when it opens",
  "changes-requested": "when changes are requested",
};
/** What starts it, in words. */
export const eventWords = (e: EventSource): string => {
  switch (e.kind) {
    case "slack":
      return e.every ? `Slack, every new message in #${e.channelName}` : `Slack, when someone mentions Aftermath in #${e.channelName}`;
    case "issue":
      return `New issue in ${repoName(e.repo)}${e.label === null ? "" : ` with the label ${e.label}`}`;
    case "pull-request":
      return `Pull request in ${repoName(e.repo)}, ${PULL_REQUEST_WORDS[e.when]}`;
    case "webhook":
      return "Webhook";
  }
};

const FIELDS_MAX = 5;
/** What a webhook's call says at a glance: its first plain fields. */
export const callFields = (body: string): ReadonlyArray<readonly [string, string]> => {
  try {
    const value = JSON.parse(body) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
    return Object.entries(value)
      .filter((e): e is [string, string | number | boolean] => ["string", "number", "boolean"].includes(typeof e[1]))
      .slice(0, FIELDS_MAX)
      .map(([k, v]) => [k, String(v).replace(/\s+/g, " ").slice(0, 120)]);
  } catch {
    return [];
  }
};

/** Something that came in and waits for the owner. */
export const Arrival = Schema.Struct({
  id: Schema.String,
  taskId: Schema.String,
  projectId: Schema.String,
  taskTitle: Schema.String,
  kind: Schema.Literals(EVENT_KINDS),
  who: Schema.String,
  title: Schema.String,
  /** `#bugs`, or the repository's name. */
  place: Schema.String,
  url: Schema.NullOr(Schema.String),
  at: NonNegativeInt,
  /** It came while this Mac slept or was off. */
  late: Schema.Boolean,
});
export type Arrival = typeof Arrival.Type;

/** What a thread was started by, shown in place of its first message. */
export const StartedBy = Schema.Struct({
  threadId: Schema.String,
  kind: Schema.Literals(EVENT_KINDS),
  who: Schema.String,
  title: Schema.String,
  body: Schema.String,
  place: Schema.String,
  /** An issue's or a pull request's. */
  number: Schema.NullOr(NonNegativeInt),
  url: Schema.NullOr(Schema.String),
  at: NonNegativeInt,
  /** The answer went back to Slack. */
  answered: Schema.Boolean,
});
export type StartedBy = typeof StartedBy.Type;

export const ArrivalsState = Schema.Struct({ waiting: Schema.Array(Arrival), started: Schema.Array(StartedBy) });
export type ArrivalsState = typeof ArrivalsState.Type;
export const ARRIVALS_EMPTY: ArrivalsState = { waiting: [], started: [] };

export const EventSources = Schema.Struct({
  /** The project's repository; null with a `github`, `access` or `place` problem, or when it has none. */
  repo: Schema.NullOr(Schema.String),
  repoProblem: Schema.NullOr(Schema.Literals(["github", "access", "place"])),
  /** Where the repository lives, when that is not GitHub. */
  place: Schema.optionalKey(ForgePlace),
  labels: Schema.Array(Schema.String),
  /** This Mac is signed in to an account that can take calls for it. */
  account: Schema.Boolean,
  /** `off`: this server has no Slack. */
  slack: Schema.Struct({
    state: Schema.Literals(["connected", "signed-out", "off"]),
    workspace: Schema.String,
    channels: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  }),
});
export type EventSources = typeof EventSources.Type;

/** The account's server could not do it: `account`: signed out; `offline`: no answer; `off`: it has no Slack. */
export class EventsUnavailable extends Schema.TaggedError<EventsUnavailable>()("EventsUnavailable", {
  reason: Schema.Literals(["account", "offline", "off", "full"]),
}) {}

export const AutomationRpcs = RpcGroup.make(
  /** What waits for the owner, and what started the threads there are; again on every change. */
  Rpc.make("WatchArrivals", { payload: {}, success: ArrivalsState, error: DbError, stream: true }),
  /** Starts what came in, or leaves it. */
  Rpc.make("AnswerArrivals", { payload: { ids: Schema.Array(Schema.String), start: Schema.Boolean }, success: Schema.Void, error: DbError }),
  Rpc.make("ReadEventSources", { payload: { projectId: Schema.String }, success: EventSources, error: Schema.Union([NotFound, DbError]) }),
  /** Where to send the browser to connect Slack. */
  Rpc.make("ConnectSlack", { payload: {}, success: Schema.Struct({ url: Schema.String }), error: Schema.Union([EventsUnavailable, DbError]) }),
  /** A new address and its secret, told this once. */
  Rpc.make("MakeWebhook", { payload: {}, success: Schema.Struct({ hookId: Schema.String, url: Schema.String, secret: Schema.String }), error: Schema.Union([EventsUnavailable, DbError]) }),
  Rpc.make("NewWebhookSecret", { payload: { hookId: Schema.String }, success: Schema.Struct({ secret: Schema.String }), error: Schema.Union([EventsUnavailable, DbError]) }),
  /** Ends an address no automation was made with. */
  Rpc.make("DropWebhook", { payload: { hookId: Schema.String }, success: Schema.Void, error: DbError }),
  /** The newest call to an address whose automation is not made yet. */
  Rpc.make("ReadWebhookCall", {
    payload: { hookId: Schema.String },
    success: Schema.NullOr(Schema.Struct({ body: Schema.String, at: NonNegativeInt })),
    error: Schema.Union([EventsUnavailable, DbError]),
  }),
);

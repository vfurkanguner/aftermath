import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { AgentId, EffortLevel, NonNegativeInt } from "./domain.js";
import { EVENT_PROBLEMS, EventSource, PULL_REQUEST_WHEN } from "./automations.js";
import { BotKeyWish, VaultKey } from "./vault.js";

/*
 * Bots: one bot has one job and one conversation (its thread). It starts by itself when something
 * happens or at a time, on the automations' engine, and every start begins with a clean head: who
 * it is (`personality`), its job, what it was told to remember and what it did lately. What it may
 * do without asking is `asks`, which the app keeps, not the agent's words.
 */

/** Its figures, each drawn from the golden ratio (`bot-figures.ts`). */
export const BOT_SHAPES = ["bowls", "arcs", "blades", "moon", "bubble", "waves", "dots", "tiles", "halves", "peak", "wheel", "bars"] as const;
export type BotShape = (typeof BOT_SHAPES)[number];
export const BOT_HUES = [162, 205, 256, 296, 340, 4, 52, 85] as const;
export const BotLook = Schema.Struct({ shape: Schema.Literals(BOT_SHAPES), hue: Schema.Literals(BOT_HUES) });
export type BotLook = typeof BotLook.Type;

export const BOT_NAME_MAX = 24;
export const BOT_JOB_MAX = 4_000;
export const BOT_PERSONALITY_MAX = 2_000;
export const BOT_MEMORY_MAX = 50;
export const BOT_MEMORY_TEXT_MAX = 300;
/** What it does, in two or three words ("Bug triage"). */
export const BOT_ROLE_MAX = 40;
/** The first names it offers itself. */
export const BOT_NAMES = [
  "Otto", "Milo", "Pip", "Iris", "Juno", "Luna", "Echo", "Remy", "Nico", "Wren", "Hugo", "Cleo",
  "Finn", "Maya", "Theo", "Ruby", "Arlo", "Nova", "Bruno", "Lila", "Ozzy", "Tess", "Rio", "Vera",
] as const;
/** Three names, others at each `turn`, none of them `taken`. */
export const botNameIdeas = (turn: number, taken: ReadonlyArray<string>): ReadonlyArray<string> => {
  const free = BOT_NAMES.filter((n) => !taken.some((t) => t.toLowerCase() === n.toLowerCase()));
  const from = free.length < 3 ? BOT_NAMES : free;
  return [0, 1, 2].map((i) => from[(turn * 3 + i) % from.length]!);
};

/** What it asks the owner before it does. Merging is always the owner's. */
export const BOT_ASKS = ["code", "issues", "people", "keys"] as const;
export type BotAsk = (typeof BOT_ASKS)[number];
export const BotAsks = Schema.Struct({
  /** Starting a thread that changes code. */
  code: Schema.Boolean,
  /** Labelling and closing issues. */
  issues: Schema.Boolean,
  /** Writing where people read it. */
  people: Schema.Boolean,
  /** Changing something with one of its keys. */
  keys: Schema.Boolean,
});
export type BotAsks = typeof BotAsks.Type;
export const BOT_ASKS_DEFAULT: BotAsks = { code: true, issues: false, people: true, keys: true };

/** What it would start on, before it is made (an issue needs its repository read first). */
export const BotWish = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("issue") }),
  Schema.Struct({ kind: Schema.Literal("pull-request"), when: Schema.Literals(PULL_REQUEST_WHEN) }),
  /** In words `parseSchedule` reads: "Mondays at 9:00". */
  Schema.Struct({ kind: Schema.Literal("time"), text: Schema.String }),
]);
export type BotWish = typeof BotWish.Type;

/**
 * It asks for its name and its look, then talks its job over (`job`: the owner's words are next, `reading`: its own).
 * `connect`: the plan needs GitHub. `tried`: the plan waits for the owner's yes, tried out before or not.
 * `hello`: the first question once it is on.
 */
export const BOT_STEPS = ["name", "look", "job", "reading", "connect", "trying", "tried", "hello", "done"] as const;
export type BotStep = (typeof BOT_STEPS)[number];

export const BOT_ITEM_KINDS = ["bug", "idea", "repeat", "question", "change", "ok", "problem", "other"] as const;
export type BotItemKind = (typeof BOT_ITEM_KINDS)[number];
/** One row of what it shows: an issue it sorted, a package it updated. */
export const BotItem = Schema.Struct({
  title: Schema.String,
  kind: Schema.Literals(BOT_ITEM_KINDS),
  number: Schema.optionalKey(NonNegativeInt),
  /** "Repeat of #479", "Idea". */
  note: Schema.optionalKey(Schema.String),
  /** Said before the note: "High". */
  level: Schema.optionalKey(Schema.String),
});
export type BotItem = typeof BotItem.Type;
export const BOT_ITEMS_MAX = 20;

export const BotSetup = Schema.Struct({
  step: Schema.Literals(BOT_STEPS),
  wishes: Schema.Array(BotWish),
  /** What the try showed, and how long it took. */
  tried: Schema.NullOr(Schema.Struct({ text: Schema.String, items: Schema.Array(BotItem), ms: NonNegativeInt })),
  /** Open issues from before it started; asked about in `hello`. */
  backlog: NonNegativeInt,
  /** Why the last step did not work, in words. */
  problem: Schema.NullOr(Schema.String),
  /** The owner's words it answers now, or could not: for another go. */
  said: Schema.optionalKey(Schema.String),
});
export type BotSetup = typeof BotSetup.Type;

export const BotStart = Schema.Struct({
  id: Schema.String,
  /** Null: at a time. */
  event: Schema.NullOr(EventSource),
  /** "Mondays at 09:00", "A new issue comes in". */
  words: Schema.String,
  nextRunAt: Schema.NullOr(NonNegativeInt),
  problem: Schema.NullOr(Schema.Literals(EVENT_PROBLEMS)),
});
export type BotStart = typeof BotStart.Type;

export const BotMemory = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  /** Who said it: "You", a person's name, or the bot's (a proposal the owner took). */
  who: Schema.String,
  at: NonNegativeInt,
  /** It waits for the owner's yes, and is not used until then. */
  proposed: Schema.Boolean,
  /** With a proposal: the ones it would take the place of. */
  replaces: Schema.Array(Schema.String),
});
export type BotMemory = typeof BotMemory.Type;

/**
 * What someone the bot is shared with gets: `ask`: its answers, and nothing is changed for them;
 * `work`: they give it work too, and every change waits for the owner's yes.
 */
export const BOT_CAN = ["ask", "work"] as const;
export type BotCan = (typeof BOT_CAN)[number];
export const BotPerson = Schema.Struct({ accountId: Schema.String, name: Schema.String, can: Schema.Literals(BOT_CAN) });
export type BotPerson = typeof BotPerson.Type;
/** Someone who has the bot's project, for the owner's Share: `can` null: not shared with them. */
export const BotCandidate = Schema.Struct({
  accountId: Schema.String,
  name: Schema.String,
  email: Schema.NullOr(Schema.String),
  can: Schema.NullOr(Schema.Literals(BOT_CAN)),
});
export type BotCandidate = typeof BotCandidate.Type;

/**
 * What keeps a bot from going on in the cloud while its Mac is off: `start`: the cloud host has not
 * got it ready yet; `agent`: nobody is signed in to its agent there; `project`: the project could not
 * be got there; `github`: it waits for something on GitHub, which is not connected there; `cloud`: there is no cloud host (any more).
 */
export const BOT_COVER_NEEDS = ["start", "agent", "project", "github", "cloud"] as const;
export const BotMacOff = Schema.Struct({ works: Schema.Boolean, needs: Schema.NullOr(Schema.Literals(BOT_COVER_NEEDS)) });
export type BotMacOff = typeof BotMacOff.Type;

export const Bot = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  threadId: Schema.String,
  /** Empty until it has one. */
  name: Schema.String,
  role: Schema.String,
  look: BotLook,
  job: Schema.String,
  personality: Schema.String,
  asks: BotAsks,
  on: Schema.Boolean,
  /** It may read and change the repository's issues. */
  github: Schema.Boolean,
  /** The owner's keys it may use (`vault.ts`). */
  keys: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, host: Schema.String })),
  /** One it asked for, until the owner answers. */
  keyWish: Schema.NullOr(BotKeyWish),
  /** `works`: while its Mac is off it goes on in Aftermath Cloud; otherwise it waits and catches up. */
  macOff: BotMacOff,
  setup: BotSetup,
  starts: Schema.Array(BotStart),
  memory: Schema.Array(BotMemory),
  /** The last thing it did, in a few words; empty: nothing yet. */
  last: Schema.String,
  lastAt: NonNegativeInt,
  createdAt: NonNegativeInt,
  /** Who else has it; to them it is only themselves. */
  people: Schema.Array(BotPerson),
  /** Set only for someone it is shared with: whose bot it is. What is only the owner's (job, memory, starts) is left out then. */
  owner: Schema.optionalKey(Schema.Struct({ name: Schema.String })),
});
export type Bot = typeof Bot.Type;

/** What started a turn of a bot, shown in place of a message. */
export const BOT_CAUSES = ["issue", "pull-request", "slack", "webhook", "time", "try", "backlog", "work", "bot", "key"] as const;
export const BotCause = Schema.Struct({
  kind: Schema.Literals(BOT_CAUSES),
  title: Schema.String,
  number: Schema.optionalKey(NonNegativeInt),
  url: Schema.optionalKey(Schema.String),
  /** `work`: the thread it did the work in. */
  threadId: Schema.optionalKey(Schema.String),
  /** `bot`: who handed it over. */
  botId: Schema.optionalKey(Schema.String),
  /** `slack`: the message, by its key among what came in; its answer goes there. */
  from: Schema.optionalKey(Schema.String),
  /** More of the same came at once. */
  more: Schema.optionalKey(NonNegativeInt),
});
export type BotCause = typeof BotCause.Type;

export const BotUsageDay = Schema.Struct({ day: Schema.String, runs: NonNegativeInt, tokens: NonNegativeInt, costUsd: Schema.NullOr(Schema.Number) });
export type BotUsageDay = typeof BotUsageDay.Type;

export const BOT_FAILURES = ["db", "not-found", "invalid", "full", "busy", "github", "vault"] as const;
export class BotFailed extends Schema.TaggedError<BotFailed>()("BotFailed", {
  reason: Schema.Literals(BOT_FAILURES),
  /** In words for the owner; empty: nothing to add to the reason. */
  message: Schema.String,
}) {}

/** The bot's own tools: `mcp__aftermath-bot__<tool>`. */
export const BOT_SERVER = "aftermath-bot";
export const botTool = (name: string): string => `mcp__${BOT_SERVER}__${name}`;
export const BOT_TOOLS = {
  plan: "plan_job",
  show: "show_items",
  remember: "remember",
  done: "say_done",
  listIssues: "list_issues",
  readIssue: "read_issue",
  listPulls: "list_pull_requests",
  readPull: "read_pull_request",
  label: "label_issue",
  close: "close_issue",
  comment: "comment_on_issue",
  answerSlack: "answer_in_slack",
  work: "start_work",
  handOver: "hand_over",
  useKey: "use_key",
  needKey: "need_key",
} as const;

const text = (v: unknown): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");
/** The rows a `show_items` call shows; what cannot be read is left out. */
export const botItemsOf = (input: unknown): ReadonlyArray<BotItem> => {
  let raw = (input as { items?: unknown } | null)?.items;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, BOT_ITEMS_MAX).flatMap((r: unknown): BotItem[] => {
    if (typeof r !== "object" || r === null) return [];
    const o = r as Record<string, unknown>;
    const title = text(o.title).slice(0, 200);
    if (title === "") return [];
    const number = Number(o.number);
    const [note, level] = [text(o.note).slice(0, 60), text(o.level).slice(0, 20)];
    return [
      {
        title,
        kind: BOT_ITEM_KINDS.find((k) => k === o.kind) ?? "other",
        ...(Number.isInteger(number) && number > 0 ? { number } : {}),
        ...(note === "" ? {} : { note }),
        ...(level === "" ? {} : { level }),
      },
    ];
  });
};

/** A `Before it changes code` line of what it asks about first. */
export const botAsksWords = (asks: BotAsks, hasKeys = false): string => {
  const what = [asks.code ? "changes code" : "", asks.issues ? "closes issues" : "", asks.people ? "writes to people" : "", asks.keys && hasKeys ? "changes things with a key" : ""].filter((w) => w !== "");
  if (what.length === 0) return "Never";
  return `Before it ${what.length === 1 ? what[0] : `${what.slice(0, -1).join(", ")} or ${what.at(-1)}`}`;
};
const WHEN_WORDS = { "check-fails": "A check fails", opened: "A pull request opens", "changes-requested": "Changes are asked for" } as const;
/** One thing goes through this many bots at most, and never to the same one twice. */
export const BOT_CHAIN_MAX = 3;
export const botEventWords = (e: EventSource): string => {
  switch (e.kind) {
    case "issue":
      return e.label === null ? "A new issue comes in" : `A new issue with the label ${e.label}`;
    case "pull-request":
      return WHEN_WORDS[e.when];
    case "slack":
      return e.every ? `A message in #${e.channelName}` : `A mention in #${e.channelName}`;
    case "webhook":
      return "Another app calls it";
  }
};
export const botWishWords = (w: BotWish): string => (w.kind === "issue" ? "A new issue comes in" : w.kind === "pull-request" ? WHEN_WORDS[w.when] : w.text);

/**
 * What someone a bot is shared with may call about its conversation; every other call reads as a
 * missing thread. Talking needs only that they have the bot, whatever they may do in the project.
 */
export const BOT_TALK_TAGS: ReadonlySet<string> = new Set(["SendMessage", "QueueMessage", "RemoveQueuedMessage", "TakeQueuedMessage", "SendQueuedNow", "InterruptTurn"]);
export const BOT_READ_TAGS: ReadonlySet<string> = new Set(["SubscribeThread", "GrantMedia", "PreviewAttachment", "GrantHtmlRender", "GrantHtmlBlock", "ListComposerCommands"]);

const one = { botId: Schema.String };
const failed = { error: BotFailed } as const;
export const BotRpcs = RpcGroup.make(
  /** The caller's bots: every one for the owner, the shared ones for someone else; again on every change. */
  Rpc.make("WatchBots", { payload: {}, success: Schema.Array(Bot), error: BotFailed, stream: true }),
  /** A new bot: its conversation opens, and there it asks for its name and what it is to do. */
  Rpc.make("CreateBot", {
    payload: {
      projectId: Schema.String,
      agent: AgentId,
      model: Schema.String,
      effort: Schema.optionalKey(EffortLevel),
      accountId: Schema.optionalKey(Schema.String),
      timezone: Schema.String,
    },
    success: Bot,
    ...failed,
  }),
  /** Its set-up: what it starts on, its name, its look. Each goes on to the next step. */
  Rpc.make("SetBotWishes", { payload: { ...one, wishes: Schema.Array(BotWish) }, success: Bot, ...failed }),
  Rpc.make("NameBot", { payload: { ...one, name: Schema.String }, success: Bot, ...failed }),
  /** `keep`: it looks good, go on. */
  Rpc.make("SetBotLook", { payload: { ...one, look: BotLook, keep: Schema.Boolean }, success: Bot, ...failed }),
  /** GitHub is looked for again; when it is there, the try begins. */
  Rpc.make("CheckBotGithub", { payload: one, success: Bot, ...failed }),
  /** During set-up: the owner's words about the job, answered in the conversation. Empty: what did not work, once more. */
  Rpc.make("TellBot", { payload: { ...one, text: Schema.String }, success: Bot, ...failed }),
  /** It shows what it would do, and changes nothing. */
  Rpc.make("TryBot", { payload: one, success: Bot, ...failed }),
  Rpc.make("StartBot", { payload: one, success: Bot, ...failed }),
  /** What was there before it started: sorted too, or left. */
  Rpc.make("AnswerBotBacklog", { payload: { ...one, sort: Schema.Boolean }, success: Bot, ...failed }),
  /** The owner has an issue it showed fixed: a thread of its own opens for it, at once. */
  Rpc.make("StartBotWork", { payload: { ...one, number: NonNegativeInt }, success: Schema.Struct({ threadId: Schema.String }), ...failed }),
  Rpc.make("UpdateBot", {
    payload: {
      ...one,
      name: Schema.optionalKey(Schema.String),
      job: Schema.optionalKey(Schema.String),
      personality: Schema.optionalKey(Schema.String),
      asks: Schema.optionalKey(BotAsks),
      on: Schema.optionalKey(Schema.Boolean),
      github: Schema.optionalKey(Schema.Boolean),
      worksWhenMacOff: Schema.optionalKey(Schema.Boolean),
    },
    success: Bot,
    ...failed,
  }),
  Rpc.make("AddBotStart", {
    payload: { ...one, timezone: Schema.String, start: Schema.Union([Schema.Struct({ event: EventSource }), Schema.Struct({ text: Schema.String })]) },
    success: Bot,
    ...failed,
  }),
  Rpc.make("RemoveBotStart", { payload: { ...one, startId: Schema.String }, success: Bot, ...failed }),
  Rpc.make("AddBotMemory", { payload: { ...one, text: Schema.String }, success: Bot, ...failed }),
  Rpc.make("RemoveBotMemory", { payload: { ...one, memoryId: Schema.String }, success: Bot, ...failed }),
  /** The owner's yes or no to what it would like to remember. */
  Rpc.make("AnswerBotMemory", { payload: { ...one, memoryId: Schema.String, keep: Schema.Boolean }, success: Bot, ...failed }),
  /** Who could have it, and who does (`BotCandidate`). */
  Rpc.make("ListBotPeople", { payload: one, success: Schema.Array(BotCandidate), ...failed }),
  /** `can` null: no longer theirs, at once. */
  Rpc.make("SetBotPerson", { payload: { ...one, accountId: Schema.String, can: Schema.NullOr(Schema.Literals(BOT_CAN)) }, success: Bot, ...failed }),
  /** The owner's keys, never what they are; again on every change. */
  Rpc.make("WatchVaultKeys", { payload: {}, success: Schema.Array(VaultKey), error: BotFailed, stream: true }),
  /** `botId`: on for that bot at once. */
  Rpc.make("AddVaultKey", {
    payload: { name: Schema.String, host: Schema.String, secret: Schema.String, botId: Schema.optionalKey(Schema.String) },
    success: Schema.Struct({ id: Schema.String }),
    ...failed,
  }),
  Rpc.make("ReplaceVaultKey", { payload: { keyId: Schema.String, secret: Schema.String }, success: Schema.Void, ...failed }),
  Rpc.make("RemoveVaultKey", { payload: { keyId: Schema.String }, success: Schema.Void, ...failed }),
  Rpc.make("SetBotKey", { payload: { ...one, keyId: Schema.String, on: Schema.Boolean }, success: Bot, ...failed }),
  /** Not now: it goes on without the key it asked for. */
  Rpc.make("DropBotKeyWish", { payload: one, success: Bot, ...failed }),
  /** The last 31 days, oldest first, every day there. */
  Rpc.make("ReadBotUsage", { payload: { ...one, timezone: Schema.String }, success: Schema.Array(BotUsageDay), ...failed }),
  /** The bot, its conversation and what starts it. */
  Rpc.make("DeleteBot", { payload: one, success: Schema.Void, ...failed }),
);

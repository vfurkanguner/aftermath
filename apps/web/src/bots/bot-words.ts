import { type Bot, BOT_TOOLS, keyMethodOf, keyOnlyReads, type BotCause, type BotItemKind, botItemsOf, type BotStart, botTool, type EventSource, type Thread } from "@aftermath/contracts";
import type { IconName } from "@/components/ui/icon-names";
import type { TurnView } from "@/data/thread-view";
import { firstName, waitingOf } from "@/lib/first-name";
import { type StepState, stringField, type ToolPart } from "@/chat/steps";

/* What a bot's rows, lines and cards say. Pure. */

export const NEW_BOT = "New bot";
export const botName = (bot: Pick<Bot, "name">): string => (bot.name === "" ? NEW_BOT : bot.name);
/** Its set-up is over: it is shared, edited, switched off. */
export const isSetUp = (bot: Pick<Bot, "setup">): boolean => bot.setup.step === "hello" || bot.setup.step === "done";
/** Its job is settled, and its owner's yes, GitHub, or what to do with the open issues is next. */
export const jobStands = (bot: Pick<Bot, "setup">): boolean => ["connect", "tried", "hello"].includes(bot.setup.step);
/** Grey: it has no name yet, or is off. */
export const isGrey = (bot: Pick<Bot, "name" | "on" | "setup">): boolean => bot.name === "" || (isSetUp(bot) && !bot.on);

const WAITS: Readonly<Record<EventSource["kind"], string>> = { issue: "Waiting for new issues", "pull-request": "Waiting for pull requests", slack: "Waiting for a message", webhook: "Waiting for a call" };
export const waitsWords = (starts: ReadonlyArray<BotStart>): string => {
  const event = starts.find((s) => s.event !== null)?.event;
  return event != null ? WAITS[event.kind] : starts[0] === undefined ? "Waiting for you" : starts[0].words;
};

export interface BotLine {
  readonly text: string;
  readonly state: "idle" | "working" | "needs-you";
}
/** Whose bot it is, for someone it is shared with: a first name, or "the owner". */
export const ownerFirst = (bot: Pick<Bot, "owner">): string => firstName(bot.owner?.name ?? "") || "the owner";
/** Its second line in the list: what it needs, what it does, or what it did last. */
export const botLine = (bot: Bot, thread: Pick<Thread, "status" | "waiting"> | undefined): BotLine => {
  const status = thread?.status;
  const needs = (text: string): BotLine => ({ text, state: "needs-you" });
  const { step, problem } = bot.setup;
  if (status === "awaiting-approval") {
    if (bot.owner !== undefined) return { text: `Waiting for ${ownerFirst(bot)}`, state: "idle" };
    const by = thread?.waiting?.by;
    return needs(by === undefined ? "Needs your answer" : waitingOf(thread!.waiting!, by));
  }
  if (step === "connect") return needs("Needs GitHub");
  if (problem !== null && !isSetUp(bot)) return needs("Could not go on");
  switch (step) {
    case "reading":
      return { text: "Thinking", state: "working" };
    case "job":
      return { text: "Needs a job", state: "idle" };
    case "trying":
      return { text: "Trying it out", state: "working" };
    case "name":
      return { text: "Needs a name", state: "idle" };
    case "look":
      return { text: "Choosing a look", state: "idle" };
    case "tried":
      return { text: "Waiting for your yes", state: "idle" };
    default:
      break;
  }
  if (status === "running") return { text: "Working", state: "working" };
  if (!bot.on) return { text: "Off", state: "idle" };
  if (bot.starts.some((s) => s.problem !== null)) return needs("Cannot see what starts it");
  if (bot.keyWish !== null) return needs(bot.keyWish.keyId === null ? `Needs a ${bot.keyWish.name} key` : `Asks for your ${bot.keyWish.name} key`);
  if (bot.memory.some((m) => m.proposed)) return needs("Wants to remember something");
  if (bot.last !== "") return { text: bot.last, state: "idle" };
  return { text: bot.owner === undefined ? waitsWords(bot.starts) : bot.role, state: "idle" };
};

export const START_ICON = (event: EventSource | null): IconName =>
  event === null ? "clock" : event.kind === "issue" ? "github" : event.kind === "pull-request" ? "pullRequest" : event.kind === "slack" ? "slack" : "webhook";
export const CAUSE_ICON: Readonly<Record<BotCause["kind"], IconName>> = {
  issue: "github",
  "pull-request": "pullRequest",
  slack: "slack",
  webhook: "webhook",
  time: "clock",
  try: "test",
  backlog: "inbox",
  work: "check",
  bot: "agent",
  key: "key",
};
/** Its starts in a row of the panel: "New issues, Mondays at 09:00". */
const SHORT: Readonly<Record<EventSource["kind"], string>> = { issue: "New issues", "pull-request": "Pull requests", slack: "Slack", webhook: "Another app" };
export const startsWords = (starts: ReadonlyArray<BotStart>): string => (starts.length === 0 ? "Nothing yet" : starts.map((s) => (s.event === null ? s.words : SHORT[s.event.kind])).join(", "));

/** "GitHub and 1 key". */
export const usesWords = (bot: Pick<Bot, "github" | "keys">): string => {
  const keys = bot.keys.length === 0 ? [] : [bot.keys.length === 1 ? "1 key" : `${bot.keys.length} keys`];
  return [...(bot.github ? ["GitHub"] : []), ...keys].join(" and ") || "Only the project";
};

export const ITEM_ICON: Readonly<Record<BotItemKind, IconName>> = {
  bug: "bug",
  idea: "tip",
  repeat: "copy",
  question: "ask",
  change: "edit",
  ok: "check",
  problem: "warning",
  other: "note",
};

const settles = (turn: Pick<TurnView, "parts">): boolean => turn.parts.some((p) => p.kind === "tool" && p.name === botTool(BOT_TOOLS.plan) && p.output !== null && !p.isError);

/** Where a turn stands in the bot's set-up, for what follows it. */
export interface SetupPlace {
  /** The owner and the bot talk its job over. */
  readonly talk: boolean;
  /** The job was settled here, last; it stands here, if there is one. */
  readonly settled: boolean;
  /** The last thing before the owner's yes: the job settled, or tried out. */
  readonly ready: boolean;
  readonly last: boolean;
}
/** `stands`: its job waits for a word of the owner's. It is shown at the end when the message that settled it was taken back. */
export const setupPlaceOf = (turns: ReadonlyArray<Pick<TurnView, "turnId" | "parts" | "cause">>, turnId: string, setUp: boolean, stands = false): SetupPlace => {
  const at = turns.findIndex((t) => t.turnId === turnId);
  if (at === -1) return { talk: false, settled: false, ready: false, last: false };
  const settled = turns.findLastIndex(settles);
  const plan = settled === -1 && stands ? turns.length - 1 : settled;
  return {
    talk: turns[at]!.cause === undefined && (at <= plan || !setUp),
    settled: at === plan,
    ready: plan !== -1 && at === Math.max(plan, turns.findLastIndex((t) => t.cause?.kind === "try")),
    last: at === turns.length - 1,
  };
};

const issue = (part: ToolPart): string => {
  const number = (part.input as { readonly number?: unknown } | null)?.number;
  return number === undefined ? "an issue" : `#${String(number)}`;
};
const PREFIX = botTool("");
/** A call of one of its own tools as a step; null for any other. */
export const botStep = (part: ToolPart, state: StepState): { readonly icon: IconName; readonly label: string; readonly detail?: string | undefined } | null => {
  if (!part.name.startsWith(PREFIX)) return null;
  const pick = (running: string, done: string, failed: string): string => (state === "running" ? running : state === "done" ? done : failed);
  switch (part.name.slice(PREFIX.length)) {
    case BOT_TOOLS.plan:
      return { icon: "plan", label: pick("Working out the job", "Worked out the job", "Could not work out the job") };
    case BOT_TOOLS.show:
      return { icon: "tasks", label: pick("Making a list", "Made a list", "Could not make a list") };
    case BOT_TOOLS.remember:
      return { icon: "bookmark", label: pick("Asking to remember", "Asked to remember", "Could not ask to remember"), detail: stringField(part, "text") };
    case BOT_TOOLS.done:
      return { icon: "check", label: pick("Finishing", "Finished", "Finished") };
    case BOT_TOOLS.listIssues:
      return { icon: "issue", label: pick("Reading the open issues", "Read the open issues", "Could not read the issues") };
    case BOT_TOOLS.listPulls:
      return { icon: "pullRequest", label: pick("Reading the pull requests", "Read the pull requests", "Could not read the pull requests") };
    case BOT_TOOLS.readPull:
    case BOT_TOOLS.readIssue:
      return { icon: "issue", label: pick("Reading", "Read", "Could not read"), detail: issue(part) };
    case BOT_TOOLS.label:
      return { icon: "tag", label: pick("Labelling", "Labelled", "Did not label"), detail: [issue(part), stringField(part, "labels")].filter(Boolean).join(" ") };
    case BOT_TOOLS.close:
      return { icon: "done", label: pick("Closing", "Closed", "Did not close"), detail: issue(part) };
    case BOT_TOOLS.comment:
      return { icon: "chat", label: pick("Writing on", "Wrote on", "Did not write on"), detail: issue(part) };
    case BOT_TOOLS.answerSlack:
      return { icon: "slack", label: pick("Answering in Slack", "Answered in Slack", "Did not answer in Slack") };
    case BOT_TOOLS.work:
      return { icon: "branch", label: pick("Opening a thread", "Opened a thread", "Did not open a thread"), detail: stringField(part, "title") };
    case BOT_TOOLS.handOver:
      return { icon: "agent", label: pick("Handing over", "Handed over", "Could not hand over"), detail: stringField(part, "title") };
    case BOT_TOOLS.useKey: {
      const key = stringField(part, "key") ?? "a key";
      return keyOnlyReads(part.input)
        ? { icon: "key", label: pick(`Looking in ${key}`, `Looked in ${key}`, `Could not look in ${key}`), detail: stringField(part, "path") }
        : { icon: "key", label: pick(`Changing something in ${key}`, `Changed something in ${key}`, `Changed nothing in ${key}`), detail: keyAsk(part.input).request };
    }
    case BOT_TOOLS.needKey:
      return { icon: "key", label: pick("Asking for a key", "Asked for a key", "Could not ask for a key"), detail: stringField(part, "service") };
    default:
      return null;
  }
};

const STARTS_ALIKE = /^(.{1,200}?)\s*[?]?$/s;
/** A `use_key` call for its owner: the bot's question, and the request as it is. */
export const keyAsk = (input: unknown): { readonly key: string; readonly title: string; readonly yes: string; readonly request: string; readonly body: string | null } => {
  const part: ToolPart = { kind: "tool", toolCallId: "", name: "", input, output: null, isError: false };
  const [key, what, sent] = [stringField(part, "key") ?? "a key", stringField(part, "what"), stringField(part, "body")];
  const reads = keyOnlyReads(input);
  const said = what === undefined ? undefined : STARTS_ALIKE.exec(what.replace(/\s+/g, " ").trim())?.[1];
  const more = [stringField(part, "headers"), stringField(part, "auth")].filter((x) => x !== undefined);
  return {
    key,
    title: said !== undefined ? `${said}?` : reads ? `Look something up with your ${key} key?` : `Change something with your ${key} key?`,
    yes: reads ? "Allow" : (stringField(part, "yes")?.slice(0, 20) ?? "Allow"),
    request: `${keyMethodOf(input) ?? "?"} ${stringField(part, "path") ?? ""}`,
    body: sent === undefined && more.length === 0 ? null : [sent, ...more].filter((x) => x !== undefined).join("\n\n"),
  };
};
/** The keys a turn has used, by name, each once. */
export const keysUsed = (parts: TurnView["parts"]): ReadonlyArray<string> => [
  ...new Set(parts.flatMap((p) => (p.kind === "tool" && p.name === botTool(BOT_TOOLS.useKey) && p.output !== null && !p.isError ? [stringField(p, "key") ?? ""] : []))),
].filter((k) => k !== "");

/** What it asks before one of its own tools runs; null for any other tool. */
export const botAsk = (toolName: string, input: unknown): { readonly title: string; readonly line: string | null } | null => {
  if (!toolName.startsWith(PREFIX)) return null;
  const part: ToolPart = { kind: "tool", toolCallId: "", name: toolName, input, output: null, isError: false };
  switch (toolName.slice(PREFIX.length)) {
    case BOT_TOOLS.label:
      return { title: `Label ${issue(part)}?`, line: stringField(part, "labels") ?? null };
    case BOT_TOOLS.close: {
      const of = (input as { readonly repeat_of?: unknown } | null)?.repeat_of;
      return { title: `Close ${issue(part)}?`, line: of === undefined ? null : `Repeat of #${String(of)}` };
    }
    case BOT_TOOLS.comment:
      return { title: `Write on ${issue(part)}?`, line: stringField(part, "text") ?? null };
    case BOT_TOOLS.answerSlack:
      return { title: "Send this answer in Slack?", line: stringField(part, "text") ?? null };
    case BOT_TOOLS.work:
      return { title: `Start on “${stringField(part, "title") ?? "this"}”?`, line: "In its own copy of the project. You merge it." };
    case BOT_TOOLS.handOver:
      return { title: `Give “${stringField(part, "title") ?? "this"}” to ${stringField(part, "to") ?? "another bot"}?`, line: null };
    case BOT_TOOLS.useKey: {
      const { title, request } = keyAsk(input);
      return { title, line: request };
    }
    default:
      return null;
  }
};
/**
 * What someone else asks for with one of its tools: the owner's yes in words, what they read while
 * they wait, and the call's own line, if it says more than its title.
 */
export const botAskedFor = (toolName: string, input: unknown): { readonly yes: string; readonly needs: string; readonly line: string | null } => {
  const line = botAsk(toolName, input)?.line ?? null;
  switch (toolName) {
    case botTool(BOT_TOOLS.close):
      return { yes: "Close it", needs: "Closing an issue", line };
    case botTool(BOT_TOOLS.label):
      return { yes: "Label it", needs: "Labelling an issue", line };
    case botTool(BOT_TOOLS.comment):
      return { yes: "Send it", needs: "Writing on an issue", line };
    case botTool(BOT_TOOLS.answerSlack):
      return { yes: "Send it", needs: "Answering in Slack", line };
    case botTool(BOT_TOOLS.work):
      return { yes: "Start it", needs: "Starting work", line };
    case botTool(BOT_TOOLS.handOver):
      return { yes: "Hand it over", needs: "Giving work to another bot", line };
    case botTool(BOT_TOOLS.useKey):
      return { yes: keyAsk(input).yes, needs: keyOnlyReads(input) ? "Looking there" : "Changing something there", line };
    default:
      return { yes: "Allow", needs: "This", line };
  }
};

/** An issue's title, from what the conversation has already shown or read of it. */
export const issueTitleIn = (turns: ReadonlyArray<Pick<TurnView, "parts" | "cause">>, number: number): string | null => {
  const listed = new RegExp(`^#${number} (.+)$`, "m");
  for (const turn of turns.toReversed()) {
    if (turn.cause?.number === number) return turn.cause.title;
    for (const p of turn.parts) {
      if (p.kind !== "tool" || !p.name.startsWith(PREFIX)) continue;
      const shown = p.name === botTool(BOT_TOOLS.show) ? botItemsOf(p.input).find((x) => x.number === number)?.title : undefined;
      const read = shown ?? listed.exec(p.output ?? "")?.[1]?.replace(/ \([^)]*, by [^)]*\)$/, "");
      if (read !== undefined) return read;
    }
  }
  return null;
};
export const botAskIcon = (toolName: string): IconName | undefined =>
  toolName === botTool(BOT_TOOLS.work) ? "branch" : toolName === botTool(BOT_TOOLS.useKey) ? "key" : toolName === botTool(BOT_TOOLS.answerSlack) ? "slack" : toolName.startsWith(PREFIX) ? "github" : undefined;

/** Which keys a bot takes to the cloud; null: none. */
export const keysAlong = (names: ReadonlyArray<string>): string | null =>
  names.length === 0 ? null : names.length === 1 ? `Its ${names[0]} key goes along, locked. The rest stay here.` : `Its ${names.length} keys go along, locked. The rest stay here.`;

import {
  BOT_ITEMS_MAX,
  BOT_JOB_MAX,
  BOT_MEMORY_TEXT_MAX,
  BOT_PERSONALITY_MAX,
  BOT_ROLE_MAX,
  BOT_SERVER,
  BOT_TOOLS,
  type BotItem,
  type BotWish,
  botItemsOf,
  KEY_METHODS,
  keyHostOf,
  keyMethodOf,
  parseSchedule,
  PULL_REQUEST_WHEN,
  type TurnTool,
  type TurnToolResult,
  type TurnToolServer,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { flag, ok, refused, whole, word } from "../panel/tool-input.js";
import type { Answer } from "./issues.js";
import type { KeyCall } from "./keys.js";
import { ITEM_KINDS_TEXT } from "./prompt.js";

/* A bot's own tools. What they do is the app's; which of them ask first is the owner's (`asks`, kept by the approval gate). */

export interface Plan {
  readonly job: string;
  readonly role: string;
  readonly personality: string;
  readonly wishes: ReadonlyArray<BotWish>;
}
export interface BotToolDeps {
  /** `plan`: its job is worked out. `try`: it shows what it would do, and changes nothing. `answer`: for someone who may only ask. */
  readonly mode: "plan" | "try" | "work" | "answer";
  readonly plan: (plan: Plan) => void;
  readonly shown: (items: ReadonlyArray<BotItem>) => void;
  readonly done: (words: string) => void;
  readonly remember: (text: string, replaces: ReadonlyArray<string>) => Effect.Effect<TurnToolResult>;
  readonly list: Effect.Effect<Answer<string>>;
  readonly read: (number: number) => Effect.Effect<Answer<string>>;
  readonly pulls: Effect.Effect<Answer<string>>;
  readonly pull: (number: number) => Effect.Effect<Answer<string>>;
  readonly label: (number: number, labels: ReadonlyArray<string>) => Effect.Effect<Answer<null>>;
  readonly close: (number: number, repeatOf: number | undefined) => Effect.Effect<Answer<null>>;
  readonly comment: (number: number, text: string) => Effect.Effect<Answer<null>>;
  /** Null: no Slack message started this turn. */
  readonly answerSlack: ((text: string) => Effect.Effect<Answer<null>>) | null;
  /** The other bots of the project that are on, by name; empty: nobody to give anything to. */
  readonly mates: ReadonlyArray<string>;
  readonly handOver: (to: string, title: string, task: string) => Effect.Effect<TurnToolResult>;
  readonly work: (title: string, task: string) => Effect.Effect<TurnToolResult>;
  /** Off: it has nothing to do with the repository's issues. */
  readonly github: boolean;
  /** Its keys by name. */
  readonly keys: ReadonlyArray<string>;
  readonly useKey: (call: KeyCall) => Effect.Effect<Answer<string>>;
  /** Null: this is not its owner asking. */
  readonly needKey: ((wish: { readonly name: string; readonly host: string; readonly why: string; readonly task: string }) => Effect.Effect<TurnToolResult>) | null;
}

const TRY_COPY = "This is a try: nothing is changed. Say what you would do instead.";
const NUMBER = { name: "number", description: "The issue's number.", required: true, type: "number" } as const;
const answered = (said: string) => Effect.map((a: Answer<unknown>) => (a.ok ? ok(typeof a.value === "string" ? a.value : said) : refused(a.why)));
const listOf = (raw: string | undefined): ReadonlyArray<string> => (raw ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "");

const planTool = (d: BotToolDeps): TurnTool => ({
  name: BOT_TOOLS.plan,
  description: "Settle your job, once you and your owner agree on it. They see it as a card and say yes there. Call it again, whole, when they want something different.",
  params: [
    { name: "job", description: "The whole job as you agreed on it: what you do, when, what you leave alone. A few plain sentences to yourself, in the owner's language. Later you know only this of your talk.", required: true },
    { name: "role", description: "What you do, in two or three words: “Bug triage”. In the owner's language.", required: true },
    {
      name: "personality",
      description: "How you are in this job: how you talk, what you care about, when you stay silent. Four to eight short lines, in the owner's language. Nothing about what you are allowed to do.",
      required: true,
    },
    { name: "on_new_issue", description: "true when a new issue on GitHub starts you. Only when your owner wants that.", required: false, values: ["true", "false"] },
    { name: "on_pull_request", description: "When a pull request starts you, which moment.", required: false, values: [...PULL_REQUEST_WHEN] },
    { name: "at_time", description: "When a time starts you: “every weekday at 9:00”, “Mondays at 9:00”, “every day at 9:00 and 18:00”, “every 5 minutes”; or a cron for what words cannot say: “*/5 8-21 * * *” is every 5 minutes from 8:00 to 22:00. In English. Only when your owner wants that.", required: false },
  ],
  call: (input) =>
    Effect.sync(() => {
      const [job, role, personality, time, pull] = [word(input, "job"), word(input, "role"), word(input, "personality"), word(input, "at_time"), word(input, "on_pull_request")];
      if (job === undefined || role === undefined || personality === undefined) return refused("job, role and personality are needed.");
      const when = PULL_REQUEST_WHEN.find((w) => w === pull);
      const read = time === undefined ? undefined : parseSchedule(time);
      if (read !== undefined && !read.ok) return refused(`at_time could not be read: ${read.error}`);
      const wishes: BotWish[] = [
        ...(flag(input, "on_new_issue") === true ? [{ kind: "issue" } as const] : []),
        ...(when === undefined ? [] : [{ kind: "pull-request", when } as const]),
        ...(read?.ok === true ? [{ kind: "time", text: read.words } as const] : []),
      ];
      d.plan({ job: job.slice(0, BOT_JOB_MAX), role: role.slice(0, BOT_ROLE_MAX), personality: personality.slice(0, BOT_PERSONALITY_MAX), wishes });
      return ok("Noted. The owner sees it now.");
    }),
});

const showTool = (d: BotToolDeps): TurnTool => ({
  name: BOT_TOOLS.show,
  description: `Show the owner a list as a card, at most ${BOT_ITEMS_MAX} rows. Do not repeat it in your text.`,
  params: [
    {
      name: "items",
      description: `A JSON list of rows: {"title": "Paid twice for one order", "kind": "bug", "number": 491, "level": "High", "note": "Bug"}. kind is one of ${ITEM_KINDS_TEXT}. number is the issue's. level and note are a word or two, such as “High” and “Repeat of #482”.`,
      required: true,
    },
  ],
  call: (input) =>
    Effect.sync(() => {
      const items = botItemsOf(input);
      if (items.length === 0) return refused("items must be a JSON list of rows with a title.");
      d.shown(items);
      return ok("Shown.");
    }),
});

/** Changes nothing during a try. */
const changing = (d: BotToolDeps, tool: TurnTool): TurnTool => (d.mode === "try" ? { ...tool, call: () => Effect.succeed(refused(TRY_COPY)) } : tool);

/** A JSON object of texts; undefined: it is not one. */
const headersOf = (raw: string): Readonly<Record<string, string>> | undefined => {
  try {
    const v: unknown = JSON.parse(raw);
    return typeof v === "object" && v !== null && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string") ? (v as Record<string, string>) : undefined;
  } catch {
    return undefined;
  }
};
const useKeyTool = (d: BotToolDeps): TurnTool => ({
  name: BOT_TOOLS.useKey,
  description:
    "Ask a service something with one of your owner's keys. Aftermath adds the key and makes the request; you never see it. Reading (GET) works at once. Anything else changes something, and your owner may be asked first.",
  params: [
    { name: "key", description: "Which key.", required: true, values: d.keys },
    { name: "method", description: "GET reads.", required: true, values: [...KEY_METHODS] },
    { name: "path", description: "The path with its query: “/v1/charges?limit=3”.", required: true },
    { name: "what", description: "For a change: what it does, as a question to your owner in their language, with names and amounts: “Refund $24.00 for order 1182?”.", required: false },
    { name: "yes", description: "For a change: the button that says yes to it, in one or two words: “Refund”.", required: false },
    { name: "body", description: "JSON, or form fields (a=1&b=2).", required: false },
    { name: "headers", description: "A JSON object, only for a version or idempotency header the service needs.", required: false },
    { name: "auth", description: "Only when the service does not take “Authorization: Bearer KEY”: the header with the word KEY in it, such as “X-Api-Key: KEY”.", required: false },
  ],
  call: (input) => {
    const [key, path, method, raw] = [word(input, "key"), word(input, "path"), keyMethodOf(input), word(input, "headers")];
    if (key === undefined || path === undefined || method === null) return Effect.succeed(refused("key, method and path are needed."));
    if (method !== "GET" && d.mode === "try") return Effect.succeed(refused(TRY_COPY));
    if (method !== "GET" && word(input, "what") === undefined) return Effect.succeed(refused("Say in what, as a question, what this changes."));
    const headers = raw === undefined ? undefined : headersOf(raw);
    if (raw !== undefined && headers === undefined) return Effect.succeed(refused("headers must be a JSON object of texts."));
    return d.useKey({ key, method, path, body: word(input, "body"), headers, auth: word(input, "auth") }).pipe(answered(""));
  },
});
const needKeyTool = (d: BotToolDeps, needKey: NonNullable<BotToolDeps["needKey"]>): TurnTool =>
  changing(d, {
    name: BOT_TOOLS.needKey,
    description: "Ask your owner for a key to a service when your job needs one you do not have. Then finish: once they give it, you are started again with task.",
    params: [
      { name: "service", description: "The service's name: “Stripe”.", required: true },
      { name: "host", description: "The address of its API: “api.stripe.com”.", required: true },
      { name: "why", description: "What you need it for, in a few words in your owner's language: “To see if the payment went through.”", required: true },
      { name: "task", description: "What you go on with once you have it, with all you need to know: you will not remember this conversation.", required: true },
    ],
    call: (input) => {
      const [name, host, why, task] = [word(input, "service"), keyHostOf(word(input, "host") ?? ""), word(input, "why"), word(input, "task")];
      if (name === undefined || why === undefined || task === undefined) return Effect.succeed(refused("service, host, why and task are needed."));
      return host === null ? Effect.succeed(refused("host must be an address alone, such as api.stripe.com.")) : needKey({ name, host, why, task });
    },
  });

const answerSlackTool = (d: BotToolDeps, answer: NonNullable<BotToolDeps["answerSlack"]>): TurnTool =>
  changing(d, {
    name: BOT_TOOLS.answerSlack,
    description: "Answer whoever wrote in Slack, in the thread of their message. Once. Your owner may read it before it goes.",
    params: [{ name: "text", description: "The whole answer, written for them: short and plain.", required: true }],
    call: (input) => {
      const text = word(input, "text");
      return text === undefined ? Effect.succeed(refused("text is empty.")) : answer(text).pipe(answered("They have it."));
    },
  });

/** Only with GitHub on. */
const ISSUES: ReadonlySet<string> = new Set([BOT_TOOLS.listIssues, BOT_TOOLS.readIssue, BOT_TOOLS.listPulls, BOT_TOOLS.readPull, BOT_TOOLS.label, BOT_TOOLS.close, BOT_TOOLS.comment]);
/** What it has while someone who may only ask it things writes. */
const ANSWERS: ReadonlySet<string> = new Set([BOT_TOOLS.show, BOT_TOOLS.listIssues, BOT_TOOLS.readIssue, BOT_TOOLS.listPulls, BOT_TOOLS.readPull, BOT_TOOLS.remember, BOT_TOOLS.done]);

export const botToolServer = (d: BotToolDeps): TurnToolServer => {
  if (d.mode === "plan") return { name: BOT_SERVER, tools: [planTool(d)] };
  const number = (input: Readonly<Record<string, unknown>>, then: (n: number) => Effect.Effect<TurnToolResult>) => {
    const n = whole(input, "number", 1);
    return n === undefined ? Effect.succeed(refused("number must be a whole number.")) : then(n);
  };
  const tools: ReadonlyArray<TurnTool> = [
      showTool(d),
      { name: BOT_TOOLS.listIssues, description: "The repository's open issues, newest first.", params: [], call: () => d.list.pipe(answered("")) },
      { name: BOT_TOOLS.readIssue, description: "One issue with its labels and comments.", params: [NUMBER], call: (input) => number(input, (n) => d.read(n).pipe(answered(""))) },
      { name: BOT_TOOLS.listPulls, description: "The repository's open pull requests, newest first, with their checks and reviews.", params: [], call: () => d.pulls.pipe(answered("")) },
      {
        name: BOT_TOOLS.readPull,
        description: "One pull request with its checks, comments, and what it changes.",
        params: [{ ...NUMBER, description: "The pull request's number." }],
        call: (input) => number(input, (n) => d.pull(n).pipe(answered(""))),
      },
      changing(d, {
        name: BOT_TOOLS.label,
        description: "Add labels to an issue. They must exist in the repository.",
        params: [NUMBER, { name: "labels", description: "The labels, with commas between them.", required: true }],
        call: (input) =>
          number(input, (n) => {
            const labels = listOf(word(input, "labels"));
            return labels.length === 0 ? Effect.succeed(refused("labels is empty.")) : d.label(n, labels).pipe(answered("Labelled."));
          }),
      }),
      changing(d, {
        name: BOT_TOOLS.close,
        description: "Close an issue that needs no work, such as a repeat.",
        params: [NUMBER, { name: "repeat_of", description: "The number of the issue it repeats, if it does.", required: false, type: "number" }],
        call: (input) => number(input, (n) => d.close(n, whole(input, "repeat_of", 1)).pipe(answered("Closed."))),
      }),
      changing(d, {
        name: BOT_TOOLS.comment,
        description: "Write a comment on an issue, for the people who read it there.",
        params: [NUMBER, { name: "text", description: "The comment.", required: true }],
        call: (input) =>
          number(input, (n) => {
            const text = word(input, "text");
            return text === undefined ? Effect.succeed(refused("text is empty.")) : d.comment(n, text).pipe(answered("Written."));
          }),
      }),
      ...(d.answerSlack === null ? [] : [answerSlackTool(d, d.answerSlack)]),
      changing(d, {
        name: BOT_TOOLS.work,
        description: "Have code changed or tests run: opens a thread with its own copy of the project, which does this one task. Its result comes to you later; do not wait for it.",
        params: [
          { name: "title", description: "The task in a few words.", required: true },
          { name: "task", description: "The whole task: what is wrong, what you know, and what done looks like. The thread knows nothing else.", required: true },
        ],
        call: (input) => {
          const [title, task] = [word(input, "title"), word(input, "task")];
          return title === undefined || task === undefined ? Effect.succeed(refused("title and task are needed.")) : d.work(title, task);
        },
      }),
      changing(d, {
        name: BOT_TOOLS.remember,
        description: "Propose something lasting to remember. It is kept only when the owner says yes.",
        params: [
          { name: "text", description: `One short sentence, at most ${BOT_MEMORY_TEXT_MAX} characters.`, required: true },
          { name: "replaces", description: "The ids in brackets of what it takes the place of, with commas between them.", required: false },
        ],
        call: (input) => {
          const text = word(input, "text");
          return text === undefined ? Effect.succeed(refused("text is empty.")) : d.remember(text, listOf(word(input, "replaces")).map((s) => s.replace(/[[\]]/g, "")));
        },
      }),
      ...(d.mates.length === 0
        ? []
        : [
            changing(d, {
              name: BOT_TOOLS.handOver,
              description: "Give something to another bot: it starts on it in its own conversation. The owner sees it in both. You get no answer.",
              params: [
                { name: "to", description: "Who.", required: true, values: d.mates },
                { name: "title", description: "What it is, in a few words.", required: true },
                { name: "task", description: "Everything it needs to know. It has not read your conversation.", required: true },
              ],
              call: (input) => {
                const [to, title, task] = [word(input, "to"), word(input, "title"), word(input, "task")];
                return to === undefined || title === undefined || task === undefined ? Effect.succeed(refused("to, title and task are needed.")) : d.handOver(to, title, task);
              },
            }),
          ]),
      ...(d.keys.length === 0 ? [] : [useKeyTool(d)]),
      ...(d.needKey === null ? [] : [needKeyTool(d, d.needKey)]),
      {
        name: BOT_TOOLS.done,
        description: "Say at the very end what you did, for the list of bots.",
        params: [{ name: "words", description: "At most six words, in the owner's language: “Sorted #491 as a bug”.", required: true }],
        call: (input) =>
          Effect.sync(() => {
            const words = word(input, "words");
            if (words === undefined) return refused("words is empty.");
            d.done(words);
            return ok("Noted.");
          }),
      },
  ];
  return { name: BOT_SERVER, tools: tools.filter((t) => (d.mode !== "answer" || ANSWERS.has(t.name)) && (d.github || !ISSUES.has(t.name))) };
};

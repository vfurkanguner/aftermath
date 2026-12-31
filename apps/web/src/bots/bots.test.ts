import type { Bot, BotUsageDay } from "@aftermath/contracts";
import { BOT_ASKS_DEFAULT, BOT_HUES, BOT_SHAPES, BOT_TOOLS, botTool } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { PartView } from "@/data/thread-view";
import { BOT_FIGURES, HUE_NAMES } from "./bot-figures";
import { anotherLook } from "./bot-look";
import { matching } from "./bot-share";
import { botAsk, botLine, isGrey, issueTitleIn, keyAsk, keysUsed, setupPlaceOf, usesWords } from "./bot-words";
import { calendarOf, levelOf } from "./usage-calendar";

const bot = (over: Partial<Bot> = {}, step: Bot["setup"]["step"] = "done"): Bot => ({
  id: "b", projectId: "p", threadId: "t", name: "Otto", role: "Bug triage", look: { shape: "bowls", hue: 162 }, job: "", personality: "", asks: BOT_ASKS_DEFAULT, on: true, github: true, keys: [], keyWish: null, macOff: { works: false, needs: null },
  setup: { step, wishes: [], tried: null, backlog: 0, problem: null }, people: [], starts: [], memory: [], last: "Sorted 3 issues", lastAt: 0, createdAt: 0, ...over,
});

describe("its line in the list", () => {
  it("says what it needs before what it did, and off before what it would remember", () => {
    const memory = [{ id: "m", text: "x", who: "Otto", at: 0, proposed: true, replaces: [] }];
    expect(botLine(bot(), { status: "idle" })).toEqual({ text: "Sorted 3 issues", state: "idle" });
    expect(botLine(bot(), { status: "running" }).state).toBe("working");
    expect(botLine(bot({ memory }), { status: "awaiting-approval" }).text).toBe("Needs your answer");
    expect(botLine(bot({ memory }), { status: "idle" }).state).toBe("needs-you");
    expect(botLine(bot({ memory, on: false }), { status: "idle" }).text).toBe("Off");
    expect(botLine(bot({}, "connect"), { status: "idle" }).text).toBe("Needs GitHub");
  });
  it("is grey without a name or when off, but not while it is set up", () => {
    expect([isGrey(bot({ name: "" })), isGrey(bot({ on: false })), isGrey(bot({ on: false }, "look"))]).toEqual([true, true, false]);
  });
});

describe("where a turn stands in the set-up", () => {
  const plan = (isError = false): PartView => ({ kind: "tool", toolCallId: "c", name: botTool(BOT_TOOLS.plan), input: {}, output: "", isError });
  const said: PartView[] = [];
  const cause = { kind: "try", title: "" } as const;
  const turns = [
    { turnId: "asks", parts: said },
    { turnId: "refused", parts: [plan(true)] },
    { turnId: "first", parts: [plan()] },
    { turnId: "try", parts: said, cause },
    { turnId: "again", parts: [plan()] },
    { turnId: "after", parts: said },
  ];
  const those = (is: keyof ReturnType<typeof setupPlaceOf>, all = turns, setUp = false) => all.filter((t) => setupPlaceOf(all, t.turnId, setUp)[is]).map((t) => t.turnId);
  it("shows the job after the turn that settled it last, and the start after that or its try", () => {
    expect([those("settled"), those("ready"), those("last")]).toEqual([["again"], ["again"], ["after"]]);
    expect([those("settled", turns.slice(0, 4)), those("ready", turns.slice(0, 4))]).toEqual([["first"], ["try"]]);
    expect([those("settled", turns.slice(0, 2)), those("ready", turns.slice(0, 2))]).toEqual([[], []]);
    // The message that settled it was taken back.
    expect(setupPlaceOf(turns.slice(0, 2), "refused", false, true)).toMatchObject({ settled: true, ready: true });
    expect(setupPlaceOf(turns, "after", true, true)).toMatchObject({ settled: false, ready: false });
  });
  it("is a talk until the job was settled last, and all along while it is set up", () => {
    expect(those("talk")).toEqual(["asks", "refused", "first", "again", "after"]);
    expect(those("talk", turns, true)).toEqual(["asks", "refused", "first", "again"]);
    expect(setupPlaceOf(turns, "gone", false)).toEqual({ talk: false, settled: false, ready: false, last: false });
  });
});

describe("the month", () => {
  const days = (last: string, n: number): BotUsageDay[] => Array.from({ length: n }, (_, i) => ({ day: new Date(Date.parse(`${last}T12:00:00Z`) - (n - 1 - i) * 86_400_000).toISOString().slice(0, 10), runs: 1, tokens: 10, costUsd: null }));
  it("counts only this month, all of it on its last day", () => {
    const m = calendarOf(days("2026-12-31", 31));
    expect([m.runs, m.tokens, m.cells.length, m.before]).toEqual([31, 310, 31, 1]);
    const f = calendarOf(days("2027-02-03", 31));
    expect([f.runs, f.cells.length, f.before, f.cells[3]!.later, f.cells[2]!.later]).toEqual([3, 28, 0, true, false]);
  });
  it("shades from none to the busiest", () => {
    expect([levelOf(0, 0), levelOf(0, 9), levelOf(1, 100), levelOf(100, 100)]).toEqual([0, 0, 1, 4]);
  });
});

it("draws every figure, names every colour, and another look differs in both", () => {
  for (const s of BOT_SHAPES) expect(BOT_FIGURES[s].length).toBeGreaterThan(0);
  for (const h of BOT_HUES) expect(HUE_NAMES[h]).toBeTruthy();
  const next = anotherLook({ shape: "bowls", hue: 162 });
  expect(next.shape).not.toBe("bowls");
  expect(next.hue).not.toBe(162);
});

it("asks in words only for its own tools", () => {
  expect(botAsk(botTool(BOT_TOOLS.close), { number: 483, repeat_of: 482 })).toEqual({ title: "Close #483?", line: "Repeat of #482" });
  expect(botAsk("Bash", {})).toBeNull();
});

describe("shared with others", () => {
  const wants = { status: "awaiting-approval", waiting: { requestId: "r", kind: "approval", text: "Wants to close #483", by: "Mina Kaya" } } as const;
  it("says who wants what to its owner, and whom it waits for to them", () => {
    expect(botLine(bot(), wants)).toEqual({ text: "Mina wants to close #483", state: "needs-you" });
    expect(botLine(bot({ owner: { name: "Ada Lin" } }), wants)).toEqual({ text: "Waiting for Ada", state: "idle" });
    expect(botLine(bot({ owner: { name: "" } }), wants).text).toBe("Waiting for the owner");
    expect(botLine(bot({ owner: { name: "Ada" }, last: "" }), { status: "idle" }).text).toBe("Bug triage");
  });
  it("finds the issue's title in what was shown or read", () => {
    const part = (name: string, input: unknown, output: string): PartView => ({ kind: "tool", toolCallId: name, name: botTool(name), input, output, isError: false }) as PartView;
    const turns = [
      { parts: [part(BOT_TOOLS.listIssues, {}, "#484 Cart crashes (again)\n#483 Dark mode on the receipt")] },
      { parts: [part(BOT_TOOLS.readIssue, { number: 482 }, "#482 Crash on an empty cart (open, by lena, labels: bug)\n\nIt happens.")] },
    ];
    expect(issueTitleIn(turns, 483)).toBe("Dark mode on the receipt");
    expect(issueTitleIn(turns, 484)).toBe("Cart crashes (again)");
    expect(issueTitleIn(turns, 482)).toBe("Crash on an empty cart");
    expect(issueTitleIn(turns, 48)).toBeNull();
  });
  it("finds a person by name or email, a whole email first", () => {
    const p = (name: string, email: string | null) => ({ accountId: name, name, email, can: null });
    const all = [p("Mina Kaya", "mina@acme.com"), p("Tom", null), p("Mina Two", "xmina@acme.com")];
    expect(matching(all, "mina").map((x) => x.name)).toEqual(["Mina Kaya", "Mina Two"]);
    expect(matching(all, " MINA@acme.com ").map((x) => x.name)).toEqual(["Mina Kaya"]);
    expect(matching(all, "zed")).toEqual([]);
  });
});

it("says what a key does, and never hides the request behind the bot's words", () => {
  const refund = { key: "Stripe", method: "POST", path: "/v1/refunds", what: "Refund  $24.00\n?", yes: "Refund", body: "a=1", headers: '{"Stripe-Version":"1"}' };
  expect(keyAsk(refund)).toEqual({ key: "Stripe", title: "Refund $24.00?", yes: "Refund", request: "POST /v1/refunds", body: 'a=1\n\n{"Stripe-Version":"1"}' });
  expect(keyAsk({ key: "Stripe", method: "POST", path: "/" })).toMatchObject({ title: "Change something with your Stripe key?", yes: "Allow", body: null });
  expect(keyAsk({ method: "nope" }).request).toBe("? ");
  const used = (input: unknown, isError = false) => ({ kind: "tool" as const, toolCallId: "", name: botTool(BOT_TOOLS.useKey), input, output: "200", isError });
  expect(keysUsed([used(refund), used(refund), used({ key: "Sentry" }, true)])).toEqual(["Stripe"]);
});

it("says what it can use", () => {
  const key = { id: "k", name: "Stripe", host: "api.stripe.com" };
  expect(usesWords(bot({ keys: [key] }))).toBe("GitHub and 1 key");
  expect(usesWords(bot({ github: false }))).toBe("Only the project");
  expect(botLine(bot({ keyWish: { name: "Stripe", host: "api.stripe.com", why: "", keyId: null } }), undefined)).toEqual({ text: "Needs a Stripe key", state: "needs-you" });
});

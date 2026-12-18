import { describe, expect, test } from "vite-plus/test";
import type { PartView, TurnView } from "@/data/thread-view";
import {
  APP_RESTART_COPY,
  NO_REPLY_COPY,
  SESSION_ERROR_COPY,
  STOPPED_COPY,
  WATCHDOG_IDLE_COPY,
  WATCHDOG_TOTAL_COPY,
  resetTime,
  turnEndMarker,
} from "./turn-end";

const turn = (over: Partial<TurnView>): TurnView => ({
  turnId: "t1",
  userText: "Sidebar'i böyle tabli yapıya çevir.",
  userActor: null,
  userAttachments: [],
  state: "completed",
  error: null,
  failureReason: null,
  failureAccountId: null,
  failureResetsAt: null,
  interruptedBy: null,
  interruptActor: null,
  suggestion: null,
  agent: null,
  model: null,
  accountId: null,
  parts: [],
  usage: null,
  ...over,
});

const text = (t: string): PartView => ({ kind: "text", partId: "p1", text: t });

describe("turnEndMarker: every way a turn ends without a reply says so (2026-12-15)", () => {
  test("a running turn has no marker", () => {
    expect(turnEndMarker(turn({ state: "running" }))).toBeNull();
  });

  test("a turn that replied has no marker", () => {
    expect(turnEndMarker(turn({ parts: [text("Done.")] }))).toBeNull();
  });

  test("a completed turn with nothing from the agent is the owner's screenshot: it says so, with Retry", () => {
    expect(turnEndMarker(turn({}))).toEqual({ kind: "no-reply", text: NO_REPLY_COPY, retry: true });
  });

  test("the CLI's 'No response requested.' is no reply either", () => {
    expect(turnEndMarker(turn({ parts: [text("No response requested.")] }))?.kind).toBe("no-reply");
  });

  test("reasoning alone is no reply", () => {
    expect(turnEndMarker(turn({ parts: [{ kind: "reasoning", partId: "r1", text: "hm" }] }))?.kind).toBe("no-reply");
  });

  test("an unprompted turn (no owner message) leaves its notice alone", () => {
    expect(turnEndMarker(turn({ userText: "" }))).toBeNull();
  });

  test("a message with attachments only is a prompt: no reply says so", () => {
    const shot = { id: "a", name: "shot.png", mime: "image/png", kind: "image", size: 1 };
    expect(turnEndMarker(turn({ userText: "", userAttachments: [shot] }))?.kind).toBe("no-reply");
  });

  test("a slash command the session answered itself (/clear) is no error", () => {
    expect(turnEndMarker(turn({ userText: "/clear" }))).toBeNull();
  });

  test("a session crash names its error, with Retry", () => {
    expect(turnEndMarker(turn({ state: "failed", error: "API Error: 500 Internal server error" }))).toEqual({
      kind: "failed",
      text: `${SESSION_ERROR_COPY}: API Error: 500 Internal server error`,
      retry: true,
    });
  });

  test("a failure without a message still says the session ended with an error", () => {
    expect(turnEndMarker(turn({ state: "failed", error: null }))?.text).toBe(SESSION_ERROR_COPY);
  });

  test("a rate limit says until when, in this Mac's time", () => {
    const now = new Date(2026, 11, 15, 17, 0);
    const resetsAt = new Date(2026, 11, 15, 19, 30).toISOString();
    expect(
      turnEndMarker(turn({ state: "failed", error: "You've hit your limit", failureResetsAt: resetsAt }), now),
    ).toEqual({ kind: "rate-limited", text: "Rate limited until 19:30", retry: true });
  });

  test("a rate limit that resets another day names the day", () => {
    const now = new Date(2026, 11, 15, 17, 0);
    expect(resetTime(new Date(2026, 11, 16, 9, 5).toISOString(), now)).toMatch(/16.*09:05/);
  });

  test("an unreadable reset time falls back to the error text", () => {
    expect(turnEndMarker(turn({ state: "failed", error: "429", failureResetsAt: "soon" }))?.kind).toBe("failed");
  });

  test("an account failure keeps its own copy; a removed account offers no Retry", () => {
    expect(
      turnEndMarker(turn({ state: "failed", error: "Not logged in", failureReason: "account-login-required" })),
    ).toEqual({ kind: "failed", text: "Not logged in", retry: true });
    expect(turnEndMarker(turn({ state: "failed", error: "gone", failureReason: "account-removed" }))?.retry).toBe(false);
  });

  test("the app restarting mid-turn says so, with Retry", () => {
    expect(turnEndMarker(turn({ state: "interrupted", interruptedBy: "app-restart" }))).toEqual({
      kind: "app-restart",
      text: APP_RESTART_COPY,
      retry: true,
    });
  });

  test("the watchdog's stops say which limit, with Retry", () => {
    expect(turnEndMarker(turn({ state: "interrupted", interruptedBy: "watchdog-idle" }))?.text).toBe(WATCHDOG_IDLE_COPY);
    expect(turnEndMarker(turn({ state: "interrupted", interruptedBy: "watchdog-total" }))?.text).toBe(WATCHDOG_TOTAL_COPY);
    expect(turnEndMarker(turn({ state: "interrupted", interruptedBy: "watchdog-total" }))?.retry).toBe(true);
  });

  test("the owner's own Stop reads Stopped, without a Retry nag", () => {
    expect(turnEndMarker(turn({ state: "interrupted", interruptedBy: "user" }))).toEqual({
      kind: "stopped",
      text: STOPPED_COPY,
      retry: false,
    });
  });
});

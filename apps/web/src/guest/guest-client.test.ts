import { GUEST_CLAIM_PATH } from "@aftermath/contracts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { makeGuestSession } from "./guest-client";

const CHAT = { title: "Fix it", lines: [], waiting: [], expiresAt: 1 };
const json = (status: number, body: unknown = {}): Response => new Response(JSON.stringify(body), { status });
const success = (value: unknown): Response => json(200, [{ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value } }]);
const failure = (error: unknown): Response => json(200, [{ _tag: "Exit", requestId: "1", exit: { _tag: "Failure", cause: [{ _tag: "Fail", error }] } }]);

/** A host: what it answers to a claim, a read and a proposal. */
const host = () => {
  const answers = { claim: () => json(200, { linkId: "l1" }), GuestReadChat: () => success(CHAT), GuestProposeMessage: () => success({}) };
  const asked: string[] = [];
  const doFetch = (async (url: string, init: RequestInit) => {
    const tag = url === GUEST_CLAIM_PATH ? "claim" : ((JSON.parse(String(init.body)) as { tag: string }).tag as keyof typeof answers);
    asked.push(tag);
    return answers[tag as keyof typeof answers]();
  }) as unknown as typeof fetch;
  return { answers, asked, session: makeGuestSession("token", doFetch) };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { hidden: false, addEventListener: () => undefined, removeEventListener: () => undefined });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("a guest link in the browser", () => {
  test("claims once, then reads every few seconds until it stops", async () => {
    const { asked, session } = host();
    const stop = session.start();
    await settle();
    expect(session.get()).toEqual({ chat: CHAT, ended: null, offline: false });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(asked).toEqual(["claim", "GuestReadChat", "GuestReadChat", "GuestReadChat"]);
    stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(asked).toHaveLength(4);
  });

  test("a Mac that does not answer is waited for, with the chat still shown", async () => {
    const { answers, session } = host();
    const stop = session.start();
    await settle();
    answers.GuestReadChat = () => {
      throw new TypeError("fetch failed");
    };
    await vi.advanceTimersByTimeAsync(3_000);
    expect(session.get()).toEqual({ chat: CHAT, ended: null, offline: true });
    answers.GuestReadChat = () => success(CHAT);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(session.get().offline).toBe(false);
    stop();
  });

  test.each([
    ["another browser holds it", 409, "other-browser"],
    ["it is gone", 404, "expired"],
  ])("a refused link ends the page: %s", async (_why, status, ended) => {
    const { answers, asked, session } = host();
    answers.claim = () => json(status);
    session.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(session.get().ended).toBe(ended);
    expect(asked).toEqual(["claim"]);
  });

  test("a revoked link ends the page and keeps what was read", async () => {
    const { answers, session } = host();
    session.start();
    await settle();
    answers.GuestReadChat = () => json(404);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(session.get()).toEqual({ chat: CHAT, ended: "expired", offline: false });
  });

  test("a proposal says why it did not go", async () => {
    const { answers, session } = host();
    expect(await session.propose("  ")).toBe("empty");
    expect(await session.propose("hi")).toBe(null);
    answers.GuestProposeMessage = () => failure({ _tag: "GuestMessageRejected", reason: "too-many" });
    expect(await session.propose("hi")).toBe("too-many");
    answers.GuestProposeMessage = () => {
      throw new TypeError("fetch failed");
    };
    expect(await session.propose("hi")).toBe("offline");
    answers.GuestProposeMessage = () => json(404);
    expect(await session.propose("hi")).toBe("ended");
    expect(session.get().ended).toBe("expired");
  });
});

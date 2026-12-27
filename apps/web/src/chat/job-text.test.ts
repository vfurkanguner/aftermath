import type { EndedJob } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { endedLine, logInCheckout, runningFor, tookText } from "./job-text";

const job = (patch: Partial<EndedJob> = {}): EndedJob => ({ id: "j1", kind: "board", command: "pnpm test", title: "Checkout test", state: "failed", ranMs: 268_000, ...patch });

describe("a background job in words", () => {
  test("its line names it as the agent did, else by its command", () => {
    expect(endedLine(job())).toBe("Checkout test finished in 4m 28s");
    const { title: _title, ...unnamed } = job({ state: "stopped", ranMs: 5_000 });
    expect(endedLine(unnamed)).toBe("pnpm test was stopped after 5s");
    expect(endedLine(job({ state: "cut", reason: "the app quit" }))).toBe("Checkout test was cut off when the app quit");
  });

  test("times are short", () => {
    const now = Date.parse("2026-12-24T12:00:00Z");
    expect(runningFor("2026-12-24T11:59:40Z", now)).toBe("now");
    expect(runningFor("2026-12-24T11:55:00Z", now)).toBe("5m");
    expect(runningFor("2026-12-24T09:40:00Z", now)).toBe("2h 20m");
    expect(tookText(7_500_000)).toBe("2h 5m");
  });

  test("only a log in the thread's checkout opens in the Editor", () => {
    expect(logInCheckout("/Users/ada/shop/.aftermath/jobs/a.log")).toBe(".aftermath/jobs/a.log");
    expect(logInCheckout("/private/tmp/claude/a.output")).toBeNull();
    expect(logInCheckout(undefined)).toBeNull();
  });
});

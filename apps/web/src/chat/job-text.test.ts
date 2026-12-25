import type { EndedJob } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { endedLine, jobToFollowUp, logInCheckout, runningFor, tookText } from "./job-text";

const job = (patch: Partial<EndedJob> = {}): EndedJob => ({ id: "j1", kind: "board", command: "pnpm test", title: "Checkout test", state: "failed", ranMs: 268_000, ...patch });
const turn = (patch: Record<string, unknown> = {}) => ({ state: "completed" as const, parts: [], userText: "Test it", userAttachments: [], ...patch });
const ended = (j: EndedJob) => ({ kind: "notice" as const, seq: 1, text: "", job: j });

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

describe("the way on after a failed job", () => {
  test("offered on the agent's own report, not after the owner wrote again", () => {
    const failed = turn({ parts: [ended(job())] });
    expect(jobToFollowUp([failed])?.id).toBe("j1");
    expect(jobToFollowUp([failed, turn({ userText: "" })])?.id).toBe("j1");
    expect(jobToFollowUp([failed, turn({ userText: "" , state: "running" })])).toBeNull();
    expect(jobToFollowUp([failed, turn()])).toBeNull();
  });

  test("never for one that went well or that the owner stopped", () => {
    expect(jobToFollowUp([turn({ parts: [ended(job({ state: "done" }))] })])).toBeNull();
    expect(jobToFollowUp([turn({ parts: [ended(job({ state: "stopped" }))] })])).toBeNull();
    // The last job decides.
    expect(jobToFollowUp([turn({ parts: [ended(job()), ended(job({ id: "j2", state: "done" }))] })])).toBeNull();
  });
});

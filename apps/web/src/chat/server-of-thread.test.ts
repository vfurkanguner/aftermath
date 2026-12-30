import type { BackgroundJob, EndedJob } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import type { PartView } from "@/data/thread-view";
import { threadServer } from "./server-of-thread";

const COMMAND = "python3 -m http.server 8765";
const START = `Start the page server again in the background: ${COMMAND}`;
const ended = (patch: Partial<EndedJob> = {}): PartView => ({
  kind: "notice",
  seq: 1,
  text: "",
  job: { id: "j1", kind: "shell", command: COMMAND, title: "Serve the page", state: "cut", ranMs: 60_000, port: 8765, ...patch },
});
const job = (patch: Partial<BackgroundJob> = {}): BackgroundJob => ({ id: "j2", kind: "shell", command: COMMAND, turnId: "now", startedAt: "2026-12-30T10:00:00Z", state: "running", port: 8765, ...patch });
const turn = (patch: Record<string, unknown> = {}) => ({ turnId: "now", state: "completed" as const, parts: [] as PartView[], userText: "Is it up?", ...patch });

describe("a server that stopped", () => {
  test("is offered in the turn it stopped in and the one after, then no more", () => {
    const stopped = { state: "stopped", port: 8765, jobId: null, start: START };
    expect(threadServer([turn({ parts: [ended()] })], [])).toEqual(stopped);
    expect(threadServer([turn({ parts: [ended()] }), turn()], [])).toEqual(stopped);
    expect(threadServer([turn({ parts: [ended()] }), turn(), turn()], [])).toBeNull();
  });

  test("is not one that never listened, finished by itself, or runs again", () => {
    expect(threadServer([turn({ parts: [ended({ port: undefined })] })], [])).toBeNull();
    expect(threadServer([turn({ parts: [ended({ state: "done" })] })], [])).toBeNull();
    expect(threadServer([turn({ parts: [ended()] }), turn({ turnId: "next" })], [job()])).toBeNull();
    // Back on another port.
    expect(threadServer([turn({ parts: [ended()] }), turn({ turnId: "next" })], [job({ port: 8766 })])).toBeNull();
  });

  test("a command cut short is named by its title", () => {
    expect(threadServer([turn({ parts: [ended({ command: "cd /a && python3 …" })] })], [])?.start).toBe("Start the page server again in the background: Serve the page");
  });

  test("no card while the agent works on something else", () => {
    expect(threadServer([turn({ parts: [ended()] }), turn({ state: "running" })], [])).toBeNull();
  });
});

describe("a server that runs", () => {
  test("shows in the turn that started it only", () => {
    expect(threadServer([turn()], [job()])).toEqual({ state: "running", port: 8765, jobId: "j2", start: START });
    expect(threadServer([turn(), turn({ turnId: "next" })], [job()])).toBeNull();
    expect(threadServer([turn()], [job({ port: undefined })])).toBeNull();
  });

  test("leaves its page's own card to show it", () => {
    const opened: PartView = {
      kind: "tool",
      toolCallId: "c1",
      name: "mcp__aftermath-browser__browser_open",
      input: { url: "http://localhost:8765/" },
      output: 'Opened st-1. Now at http://localhost:8765/ — page title (untrusted): "Car race".',
      isError: false,
    } as unknown as PartView;
    expect(threadServer([turn({ parts: [opened] })], [job()])).toBeNull();
    expect(threadServer([turn({ parts: [opened] })], [job({ port: 3000 })])?.state).toBe("running");
  });
});

describe("asked to start", () => {
  const asked = (patch: Record<string, unknown> = {}) => [turn({ parts: [ended()] }), turn({ userText: START, ...patch })];
  test("starting, until it listens", () => {
    expect(threadServer(asked({ state: "running" }), [])?.state).toBe("starting");
    expect(threadServer(asked({ state: "running" }), [job({ port: undefined })])?.state).toBe("starting");
    expect(threadServer(asked({ state: "running" }), [job()])?.state).toBe("running");
  });

  test("a turn that ended: running with a job, stopped when cancelled, else it did not start", () => {
    expect(threadServer(asked(), [job({ port: undefined })])).toMatchObject({ state: "running", port: null });
    expect(threadServer(asked({ state: "interrupted" }), [])).toMatchObject({ state: "stopped", start: START });
    expect(threadServer(asked({ state: "failed" }), [])?.state).toBe("failed");
    // Nothing was started and nothing failed: what the agent said stands.
    expect(threadServer(asked(), [])).toBeNull();
    expect(threadServer(asked(), [job({ turnId: "earlier" })])).toMatchObject({ state: "running", port: 8765 });
  });

  test("one that ended again: right away it never started, later it stopped", () => {
    expect(threadServer(asked({ parts: [ended({ state: "failed", ranMs: 900 })] }), [])?.state).toBe("failed");
    expect(threadServer(asked({ parts: [ended({ state: "failed" })] }), [])?.state).toBe("stopped");
    expect(threadServer(asked({ parts: [ended({ state: "stopped", ranMs: 900 })] }), [])?.state).toBe("stopped");
    expect(threadServer(asked({ parts: [ended({ state: "stopped", port: undefined })] }), [])?.state).toBe("stopped");
  });
});

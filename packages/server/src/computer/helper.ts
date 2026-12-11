import { type ChildProcess, spawn } from "node:child_process";

/*
 * Computer use (card 2026-12-11): one action = one run of the device helper in its `--computer`
 * mode (apps/device-helper/Sources/DeviceHelper/Computer.swift). The server writes one JSON request
 * on its stdin and reads one JSON line back. macOS attributes Screen Recording and Accessibility to
 * Aftermath (the helper's responsible app), so the helper sees exactly what the owner granted.
 *
 * Stop: the chat's running helpers are killed at once (SIGKILL) and the chat is halted, so a call
 * the agent had queued is refused, until its next turn starts.
 */

export const COMPUTER_HELPER_TIMEOUT_MS = 20_000;
const OUTPUT_MAX_BYTES = 32 * 1024 * 1024;

export type HelperAnswer =
  | ({ readonly ok: true } & Readonly<Record<string, unknown>>)
  | { readonly ok: false; readonly error: string; readonly detail?: string };

export interface ComputerHelper {
  /** Runs one request for `threadId`'s chat; never rejects (a failure is `ok: false`). */
  readonly run: (threadId: string, request: Readonly<Record<string, unknown>>) => Promise<HelperAnswer>;
}

const running = new Map<string, Set<ChildProcess>>();
const halted = new Set<string>();

/** Stop: kills the chat's running actions now; later calls are refused until `resumeComputer`. */
export const stopComputer = (threadId: string): void => {
  halted.add(threadId);
  for (const child of running.get(threadId) ?? []) child.kill("SIGKILL");
  running.delete(threadId);
};

/** A new turn of the chat starts: its calls run again. */
export const resumeComputer = (threadId: string): void => {
  halted.delete(threadId);
};

export const computerHalted = (threadId: string): boolean => halted.has(threadId);

/** The helper binary at `binary` (null: this build has none). */
export const makeComputerHelper = (binary: () => string | null, timeoutMs = COMPUTER_HELPER_TIMEOUT_MS): ComputerHelper => ({
  run: (threadId, request) =>
    new Promise<HelperAnswer>((resolve) => {
      if (halted.has(threadId)) {
        resolve({ ok: false, error: "stopped" });
        return;
      }
      const path = binary();
      if (path === null) {
        resolve({ ok: false, error: "helper-missing" });
        return;
      }
      let child: ChildProcess;
      try {
        child = spawn(path, ["--computer"], { stdio: ["pipe", "pipe", "pipe"] });
      } catch {
        resolve({ ok: false, error: "failed", detail: "the helper did not start" });
        return;
      }
      const set = running.get(threadId) ?? new Set<ChildProcess>();
      set.add(child);
      running.set(threadId, set);
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = (answer: HelperAnswer): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        running.get(threadId)?.delete(child);
        if (running.get(threadId)?.size === 0) running.delete(threadId);
        resolve(answer);
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish({ ok: false, error: "timeout" });
      }, timeoutMs);
      child.stdout?.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > OUTPUT_MAX_BYTES) {
          child.kill("SIGKILL");
          finish({ ok: false, error: "failed", detail: "the helper's answer was too large" });
          return;
        }
        chunks.push(chunk);
      });
      child.stderr?.resume();
      child.on("error", () => finish({ ok: false, error: "failed", detail: "the helper did not start" }));
      child.on("close", (_code, signal) => {
        if (signal === "SIGKILL" && halted.has(threadId)) {
          finish({ ok: false, error: "stopped" });
          return;
        }
        const text = Buffer.concat(chunks).toString("utf8").trim().split("\n").at(-1) ?? "";
        try {
          const parsed = JSON.parse(text) as unknown;
          if (typeof parsed !== "object" || parsed === null || typeof (parsed as { ok?: unknown }).ok !== "boolean") throw new Error("shape");
          const answer = parsed as { ok: boolean; error?: unknown; detail?: unknown };
          finish(
            answer.ok
              ? (parsed as HelperAnswer)
              : {
                  ok: false,
                  error: typeof answer.error === "string" ? answer.error : "failed",
                  ...(typeof answer.detail === "string" ? { detail: answer.detail } : {}),
                },
          );
        } catch {
          finish({ ok: false, error: "failed", detail: "the helper's answer could not be read" });
        }
      });
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(`${JSON.stringify(request)}\n`);
    }),
});

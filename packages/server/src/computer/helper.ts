import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * Computer use (card 2026-12-11; owner decision 2026-12-12): one action = one run of
 * "Aftermath Computer Use.app" (apps/device-helper/Sources/ComputerUse). Its launcher starts the
 * worker on the app's own account (responsibility disclaimed), so macOS checks Screen Recording and
 * Accessibility for THAT bundle, never for Aftermath: Aftermath and everything it starts (agent
 * CLIs, their Bash, card agents) never hold them. The server writes one JSON request on its stdin
 * and reads one JSON line back.
 *
 * Stop: the chat's running actions are killed at once (SIGKILL to the launcher's whole process
 * group, the worker included) and the chat is halted, so a queued call is refused until its next
 * turn starts.
 */

export const COMPUTER_USE_APP = "Aftermath Computer Use.app";
export const COMPUTER_USE_EXECUTABLE = "aftermath-computer-use";
const ASAR_SEGMENT = "/app.asar/";
const inApp = (dir: string): string => join(dir, COMPUTER_USE_APP, "Contents/MacOS", COMPUTER_USE_EXECUTABLE);

/**
 * The computer-use app's executable, first found of: `Contents/Resources` of the app whose asar this
 * bundle runs from; `process.resourcesPath`; the workspace build (dev). `override`: E2E's fake.
 */
export const computerUsePath = (override?: string): string | null => {
  if (override !== undefined) return existsSync(override) ? override : null;
  const candidates: string[] = [];
  const here = dirname(fileURLToPath(import.meta.url));
  const asarAt = `${here}/`.indexOf(ASAR_SEGMENT);
  if (asarAt >= 0) candidates.push(inApp(here.slice(0, asarAt)));
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resources === "string" && resources !== "") candidates.push(inApp(resources));
  if (asarAt < 0) candidates.push(inApp(resolve(here, "../../../apps/device-helper/.build/release")));
  return candidates.find((p) => existsSync(p)) ?? null;
};

/** SIGKILL to the child's process group (the launcher and the worker it started). */
const killGroup = (child: ChildProcess): void => {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
};

export const COMPUTER_HELPER_TIMEOUT_MS = 20_000;
const OUTPUT_MAX_BYTES = 32 * 1024 * 1024;

export type HelperAnswer =
  | ({ readonly ok: true } & Readonly<Record<string, unknown>>)
  | { readonly ok: false; readonly error: string; readonly detail?: string };

export interface ComputerHelper {
  /** Runs one request for `threadId`'s chat; never rejects (a failure is `ok: false`). */
  readonly run: (threadId: string, request: Readonly<Record<string, unknown>>) => Promise<HelperAnswer>;
}

/**
 * Review round 5: the computer-use app serves only a request it got through this handshake, on fd 3,
 * a socket this server opens for that one spawn and for no other process. The launcher writes
 * `HELLO <its pid>`; the server answers `REQUEST <that pid> <json>` only when the pid is the child it
 * just started. A command the server starts for someone else (an MCP server from a repo's `.mcp.json`,
 * the login shell) that `exec`s the launcher has the right parent but no such conversation on fd 3:
 * it gets nothing, and the app refuses ("caller").
 */
export const HANDSHAKE_PREFIX = "AFTERMATH-COMPUTER-USE/1";
const HANDSHAKE_LINE_MAX = 64;

/** The answer to one handshake line from the child `childPid`, or null when it is not its HELLO. */
export const handshakeReply = (line: string, childPid: number | undefined, request: Readonly<Record<string, unknown>>): string | null =>
  childPid !== undefined && line === `${HANDSHAKE_PREFIX} HELLO ${childPid}`
    ? `${HANDSHAKE_PREFIX} REQUEST ${childPid} ${JSON.stringify(request)}\n`
    : null;

const running = new Map<string, Set<ChildProcess>>();
/** The app each running action acts on (lowercase bundle id), for a Revoke of that app alone. */
const actingOn = new WeakMap<ChildProcess, string>();
/** Children killed by a Revoke: they answer `revoked`, not a failure. */
const revokedKills = new WeakSet<ChildProcess>();
const halted = new Set<string>();

/** Stop: kills the chat's running actions now; later calls are refused until `resumeComputer`. */
export const stopComputer = (threadId: string): void => {
  halted.add(threadId);
  for (const child of running.get(threadId) ?? []) killGroup(child);
  running.delete(threadId);
};

/**
 * The owner's Revoke of one app: its actions already running in the chat end now (the grant is
 * gone too, so the next one is refused). The chat's other apps keep running.
 */
export const stopComputerApp = (threadId: string, bundleId: string): void => {
  const target = bundleId.toLowerCase();
  for (const child of running.get(threadId) ?? []) {
    if (actingOn.get(child) !== target) continue;
    revokedKills.add(child);
    killGroup(child);
  }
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
        // Its own process group: Stop and the timeout end the launcher and the worker together.
        // fd 3: the handshake socket, opened for this spawn only (the request never goes on stdin).
        child = spawn(path, [], { stdio: ["ignore", "pipe", "pipe", "pipe"], detached: true });
      } catch {
        resolve({ ok: false, error: "failed", detail: "the helper did not start" });
        return;
      }
      const set = running.get(threadId) ?? new Set<ChildProcess>();
      set.add(child);
      running.set(threadId, set);
      if (typeof request["bundleId"] === "string") actingOn.set(child, request["bundleId"].toLowerCase());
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
        killGroup(child);
        finish({ ok: false, error: "timeout" });
      }, timeoutMs);
      child.stdout?.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > OUTPUT_MAX_BYTES) {
          killGroup(child);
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
        if (revokedKills.has(child)) {
          finish({ ok: false, error: "revoked" });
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
      const channel = child.stdio[3] as (NodeJS.ReadWriteStream & { on: (e: string, f: (...a: unknown[]) => void) => unknown }) | null | undefined;
      if (channel !== null && channel !== undefined) {
        let pending = "";
        let answered = false;
        channel.on("error", () => undefined);
        channel.on("data", (chunk: unknown) => {
          if (answered) return;
          pending += String(chunk);
          if (pending.length > HANDSHAKE_LINE_MAX && !pending.includes("\n")) return;
          const at = pending.indexOf("\n");
          if (at < 0) return;
          const reply = handshakeReply(pending.slice(0, at), child.pid, request);
          answered = true;
          channel.write(reply ?? `${HANDSHAKE_PREFIX} REFUSED\n`);
        });
      }
    }),
});

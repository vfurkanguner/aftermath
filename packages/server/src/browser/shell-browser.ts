import { randomUUID } from "node:crypto";
import type { BrowserOp, SERVER_TO_SHELL, SHELL_TO_SERVER } from "@aftermath/contracts";
import { Effect, Stream } from "effect";

/*
 * The server's side of the browser pane (spec 2026-12-07 §2): a tool call becomes one
 * `browser-command` to the desktop main over the utility process's `parentPort`, answered by one
 * `browser-result` of the same id. The standalone server has no main: every call answers "not
 * available" at once. A main that does not answer in time (a respawned window, a hung page) is a
 * timeout, never a hang.
 */

export const BROWSER_COMMAND_TIMEOUT_MS = 30_000;

export const SHELL_BROWSER_COPY = {
  unavailable: "The browser is not available here: Aftermath's browser pane needs the desktop app.",
  timeout: "The browser did not answer in time. Try again.",
} as const;

export interface BrowserCommand {
  readonly chatKey: string;
  readonly projectId: string;
  readonly folder?: string | undefined;
  readonly op: BrowserOp;
  readonly args: Readonly<Record<string, string>>;
  readonly allowlist: ReadonlyArray<string>;
  readonly tabCap: number;
}

export interface BrowserAnswer {
  readonly ok: boolean;
  readonly text: string;
  readonly image?: string;
  readonly url?: string;
}

export interface ShellBrowser {
  /** Runs one command against the chat's browser; never fails (a refusal is `ok: false`). */
  readonly run: (command: BrowserCommand) => Promise<BrowserAnswer>;
  /** Feeds the main's messages in; anything but a `browser-result` is ignored. */
  readonly onMessage: (message: SHELL_TO_SERVER) => void;
}

export interface ShellBrowserPort {
  readonly connected: boolean;
  readonly post: (message: SERVER_TO_SHELL) => void;
}

export const makeShellBrowser = (port: ShellBrowserPort, timeoutMs = BROWSER_COMMAND_TIMEOUT_MS): ShellBrowser => {
  const pending = new Map<string, (answer: BrowserAnswer) => void>();
  return {
    run: (command) => {
      if (!port.connected) return Promise.resolve({ ok: false, text: SHELL_BROWSER_COPY.unavailable });
      const id = randomUUID();
      return new Promise<BrowserAnswer>((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve({ ok: false, text: SHELL_BROWSER_COPY.timeout });
        }, timeoutMs);
        pending.set(id, (answer) => {
          clearTimeout(timer);
          pending.delete(id);
          resolve(answer);
        });
        port.post({
          type: "browser-command",
          id,
          chatKey: command.chatKey,
          projectId: command.projectId,
          ...(command.folder === undefined ? {} : { folder: command.folder }),
          op: command.op,
          args: { ...command.args },
          allowlist: [...command.allowlist],
          tabCap: command.tabCap,
        });
      });
    },
    onMessage: (message) => {
      if (message.type !== "browser-result") return;
      const settle = pending.get(message.id);
      if (settle === undefined) return; // late (timed out) or unknown: dropped
      settle({
        ok: message.ok,
        text: message.text,
        ...(message.image === undefined ? {} : { image: message.image }),
        ...(message.url === undefined ? {} : { url: message.url }),
      });
    },
  };
};

/** Feeds `browser` the main's messages until interrupted. */
export const followShellBrowser = (browser: ShellBrowser, messages: Stream.Stream<SHELL_TO_SERVER>): Effect.Effect<void> =>
  Stream.runForEach(messages, (message) => Effect.sync(() => browser.onMessage(message)));

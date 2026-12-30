import { SERVER_TO_SHELL, SHELL_TO_SERVER } from "@aftermath/contracts";
import { Context, Effect, Layer, Option, Queue, Schema, Stream } from "effect";

/*
 * The server's side of the desktop main ↔ server channel (spec §10.6 ruling 1): typed messages on
 * the utility process's existing `parentPort`. The standalone server has no parent, so it gets
 * `noopShellPort` and never notifies. Logs carry reason tags only, never message text.
 */

/** The subset of Electron's utility-process `parentPort` (an EventEmitter) this module uses. */
export interface ParentPortLike {
  postMessage(message: unknown): void;
  on(event: "message", listener: (event: { data: unknown }) => void): unknown;
  off(event: "message", listener: (event: { data: unknown }) => void): unknown;
}

export interface ShellPortShape {
  /** False for the standalone server: there is no desktop to show anything, so nothing notifies. */
  readonly connected: boolean;
  /**
   * Cloud 1: the port keeps the account token and the MCP secrets (`account-token`, `mcp-secrets`)
   * though nothing else is connected: the headless server's secrets folder on the data volume.
   * A connected port (the desktop main's Keychain) always keeps them.
   */
  readonly keepsSecrets?: boolean;
  /**
   * The port answers `browser-command`, `print-page` and `draw-page` though no desktop is connected: a
   * host's own headless Chromium (`headless-shell/`). A connected port (the desktop main) always does.
   */
  readonly hasBrowser?: boolean;
  /** Sends one message to the main; an invalid or undeliverable one is dropped (logged by tag). */
  readonly post: (message: SERVER_TO_SHELL) => void;
  /** The main's window-state and click messages. Each subscription holds one listener, released when it ends. */
  readonly messages: Stream.Stream<SHELL_TO_SERVER>;
}

export class ShellPort extends Context.Service<ShellPort, ShellPortShape>()("aftermath/ShellPort") {}

const log = (line: string) => console.error(`[server] ${line}`);
const isServerToShell = Schema.is(SERVER_TO_SHELL);
const decodeShellMessage = Schema.decodeUnknownOption(SHELL_TO_SERVER);

export const makeParentShellPort = (port: ParentPortLike): ShellPortShape => ({
  connected: true,
  post: (message) => {
    // The contract length-checks titles and bodies; copy.ts already cuts them, so a refusal here is a bug.
    if (!isServerToShell(message)) {
      log("shell-port: dropped an invalid outgoing message");
      return;
    }
    try {
      port.postMessage(message);
    } catch {
      log("shell-port: post failed");
    }
  },
  messages: Stream.callback<SHELL_TO_SERVER>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = ({ data }: { data: unknown }) => {
          // The first message is SERVER_CONFIG (consumed by main.ts); anything else that is not
          // a shell message is ignored.
          const decoded = decodeShellMessage(data);
          if (Option.isSome(decoded)) Queue.offerUnsafe(queue, decoded.value);
        };
        port.on("message", listener);
        return listener;
      }),
      (listener) => Effect.sync(() => void port.off("message", listener)),
    ),
  ),
});

/** The standalone server's port: posts nothing, hears nothing. */
export const noopShellPort: ShellPortShape = {
  connected: false,
  post: () => undefined,
  messages: Stream.empty,
};

/** The port as the browser tools and the page printer see it: connected when something there answers them. */
export const browserPortOf = (port: ShellPortShape): ShellPortShape => ({ ...port, connected: port.connected || port.hasBrowser === true });

export const shellPortLayer = (shape: ShellPortShape) => Layer.succeed(ShellPort, shape);

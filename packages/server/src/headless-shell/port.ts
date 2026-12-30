import type { SHELL_TO_SERVER } from "@aftermath/contracts";
import { Effect, Queue, Stream } from "effect";
import type { ShellPortShape } from "../notify/shell-port.js";
import type { HeadlessShell } from "./shell.js";

/**
 * `port` with a browser of this host's own: the messages a headless Chromium answers go to it, the
 * rest where they went. `connected` stays as it was: there is still no desktop here.
 */
export const withHeadlessShell = (port: ShellPortShape, make: (answer: (message: SHELL_TO_SERVER) => void) => HeadlessShell): ShellPortShape => {
  const listeners = new Set<(message: SHELL_TO_SERVER) => void>();
  const shell = make((message) => {
    for (const listener of [...listeners]) listener(message);
  });
  const answers = Stream.callback<SHELL_TO_SERVER>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = (message: SHELL_TO_SERVER) => void Queue.offerUnsafe(queue, message);
        listeners.add(listener);
        return listener;
      }),
      (listener) => Effect.sync(() => void listeners.delete(listener)),
    ),
  );
  return {
    ...port,
    hasBrowser: true,
    post: (message) => {
      if (!shell.post(message)) port.post(message);
    },
    messages: Stream.merge(port.messages, answers),
  };
};

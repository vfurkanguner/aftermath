/*
 * C1 §8: a promise rejected with no handler (a fire-and-forget `void` somewhere) is logged, never a
 * crash. Without a listener Node ends the process on one, which takes every running card turn
 * down with the server. The line names the error and where it came from (its stack frames); the
 * error's message is left out, as elsewhere in the server's log, since it may carry a value.
 */

/** At most this many stack frames are logged per rejection. */
const STACK_FRAMES_MAX = 8;

/** The rejection's name and the frames of its stack (never its message). */
export const describeRejection = (reason: unknown): string => {
  if (!(reason instanceof Error)) return reason === null ? "null" : typeof reason;
  const frames = (reason.stack ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "))
    .slice(0, STACK_FRAMES_MAX);
  return frames.length === 0 ? reason.name : `${reason.name} ${frames.join(" | ")}`;
};

let installed = false;

/** Installs the process-wide `unhandledRejection` listener once; later calls do nothing. */
export const logUnhandledRejections = (log: (line: string) => void = (line) => console.error(line)): void => {
  if (installed) return;
  installed = true;
  process.on("unhandledRejection", (reason) => {
    try {
      log(`[server] unhandled rejection: ${describeRejection(reason)}`);
    } catch {
      // A failing log never brings the server down either.
    }
  });
};

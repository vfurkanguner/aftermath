import { mkdirSync } from "node:fs";
import { SERVER_READY } from "@aftermath/contracts";
import { Cause, Effect, Logger, Schema } from "effect";
import { readConfig } from "./config.js";
import { ServerStartError, startServer } from "./http.js";

const encodeReady = Schema.encodeSync(SERVER_READY);

const EXIT_FAILED = 1;
const EXIT_OK = 0;
const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGINT"] as const;

interface Booted {
  readonly result: SERVER_READY;
  readonly close: Effect.Effect<void>;
}

const failed = (message: string): Booted => ({
  result: { type: "failed", message },
  close: Effect.void,
});

export const boot = (env: NodeJS.ProcessEnv): Effect.Effect<Booted> =>
  Effect.gen(function* () {
    const config = readConfig(env);
    if (config.failBoot) {
      return yield* Effect.fail(new ServerStartError({ message: "forced boot failure" }));
    }
    if (config.token === undefined) {
      return yield* Effect.fail(new ServerStartError({ message: "AFTERMATH_TOKEN is not set" }));
    }
    const token = config.token;
    yield* Effect.try({
      try: () => mkdirSync(config.dataDir, { recursive: true }),
      catch: (cause) =>
        new ServerStartError({ message: `cannot create data dir ${config.dataDir}`, cause }),
    });
    const { port, close } = yield* startServer({
      token,
      dataDir: config.dataDir,
      version: config.version,
    });
    return { result: { type: "ready" as const, port }, close };
  }).pipe(
    // Typed failures and defects alike become a `failed` message.
    Effect.catchCause((cause) =>
      Effect.succeed(failed(Cause.pretty(cause).split("\n")[0] ?? "boot failed")),
    ),
    // Stdout is reserved for the ready line, so all logs go to stderr.
    Effect.provideService(Logger.LogToStderr, true),
  );

/**
 * Boots the server, reports once through `report`, then serves until SIGTERM or
 * SIGINT, which close the listener and exit 0. Any failure reports `failed` and
 * exits 1.
 */
/** Resolves once the message has been handed off and may safely precede an exit. */
export type Report = (message: SERVER_READY) => Promise<void> | void;

export const runEntry = (report: Report): void => {
  const exitAfterReport = (message: SERVER_READY): void => {
    Promise.resolve()
      .then(() => report(message))
      .catch(() => undefined)
      .finally(() => process.exit(EXIT_FAILED));
  };
  const fail = (message: string): void => exitAfterReport({ type: "failed", message });
  Effect.runPromise(boot(process.env))
    .then(({ result, close }) => {
      if (result.type === "failed") return exitAfterReport(encodeReady(result));
      void report(encodeReady(result));
      for (const signal of SHUTDOWN_SIGNALS) {
        process.once(signal, () => {
          Effect.runPromise(close).finally(() => process.exit(EXIT_OK));
        });
      }
    })
    .catch((cause: unknown) => fail(cause instanceof Error ? cause.message : String(cause)));
};

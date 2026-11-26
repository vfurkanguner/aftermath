import { mkdirSync } from "node:fs";
import { SERVER_READY } from "@aftermath/contracts";
import { Effect, Schema } from "effect";
import { readConfig } from "./config.js";
import { ServerStartError, startServer } from "./http.js";

const encodeReady = Schema.encodeSync(SERVER_READY);

export const boot = (env: NodeJS.ProcessEnv): Effect.Effect<SERVER_READY> =>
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
    const { port } = yield* startServer({
      token,
      dataDir: config.dataDir,
      version: config.version,
    });
    return { type: "ready" as const, port };
  }).pipe(
    Effect.catch((e: ServerStartError) =>
      Effect.succeed({ type: "failed" as const, message: e.message }),
    ),
  );

export const runEntry = (report: (message: SERVER_READY) => void): void => {
  Effect.runPromise(boot(process.env)).then((result) => {
    report(encodeReady(result));
    if (result.type === "failed") process.exit(1);
  });
};

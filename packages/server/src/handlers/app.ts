import { AppRpcs } from "@aftermath/contracts";
import { Effect } from "effect";

export const makeAppHandlers = (info: {
  readonly version: string;
  readonly dataDir: string;
  readonly startedAt: string;
}) =>
  AppRpcs.toLayer({
    GetAppInfo: () =>
      Effect.succeed({
        version: info.version,
        serverStartedAt: info.startedAt,
        dataDir: info.dataDir,
        pid: process.pid,
      }),
    // Stub: Task 2 implements it (event-loop histogram, memory, live terminals).
    GetServerStats: () => Effect.die("wired in Task 2"),
  });

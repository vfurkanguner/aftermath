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
  });

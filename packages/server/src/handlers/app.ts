import { AppRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { PerfMonitor, serverStats } from "../perf.js";
import { TerminalService } from "../terminal/terminal-service.js";

export const makeAppHandlers = (info: {
  readonly version: string;
  readonly dataDir: string;
  readonly startedAt: string;
}) =>
  AppRpcs.toLayer(
    Effect.gen(function* () {
      const perf = yield* PerfMonitor;
      const terminals = yield* TerminalService;
      return {
        GetAppInfo: () =>
          Effect.succeed({
            version: info.version,
            serverStartedAt: info.startedAt,
            dataDir: info.dataDir,
            pid: process.pid,
          }),
        // Numbers only: loop delay, memory and the live terminal count.
        GetServerStats: ({ reset }) =>
          serverStats(reset === true).pipe(
            Effect.provideService(PerfMonitor, perf),
            Effect.provideService(TerminalService, terminals),
          ),
      };
    }),
  );

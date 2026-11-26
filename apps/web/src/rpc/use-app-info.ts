import type { AppInfo } from "@aftermath/contracts";
import { Cause, Duration, Effect } from "effect";
import { useEffect, useState } from "react";
import { rpcClient } from "./client";

export type ServerStatus = "connecting" | "connected" | "disconnected";
export interface AppInfoState {
  readonly status: ServerStatus;
  readonly info?: AppInfo;
}

/** Never let the per-launch token reach a log line. */
const redact = (text: string): string => text.replace(/token=[^&\s"')]+/g, "token=<redacted>");

const RECONNECT_EVERY = Duration.seconds(2);
const CALL_TIMEOUT = Duration.seconds(3);

/**
 * Connects, reads app info, then re-asks every 2 s as a liveness probe. Any
 * failure (socket drop, timeout) flips to `disconnected` and retries every 2 s.
 * Without `window.aftermath` (plain browser) it stays `disconnected`.
 */
export function useAppInfo(): AppInfoState {
  const [state, setState] = useState<AppInfoState>({ status: "connecting" });

  useEffect(() => {
    const config = window.aftermath;
    if (!config) {
      setState({ status: "disconnected" });
      return;
    }

    const session = Effect.scoped(
      Effect.gen(function* () {
        const client = yield* rpcClient(config);
        const ask = client.GetAppInfo({}).pipe(Effect.timeout(CALL_TIMEOUT));
        for (;;) {
          const info = yield* ask;
          setState({ status: "connected", info });
          yield* Effect.sleep(RECONNECT_EVERY);
        }
      }),
    );

    const loop = Effect.gen(function* () {
      for (;;) {
        yield* session.pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() =>
              console.warn("[aftermath] server connection failed:", redact(Cause.pretty(cause))),
            ),
          ),
        );
        // A fresh object drops the stale `info`; status stays disconnected until a call succeeds.
        setState({ status: "disconnected" });
        yield* Effect.sleep(RECONNECT_EVERY);
      }
    });

    const fiber = Effect.runFork(loop);
    return () => {
      fiber.interruptUnsafe();
    };
  }, []);

  return state;
}

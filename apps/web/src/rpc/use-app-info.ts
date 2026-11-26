import type { AppInfo } from "@aftermath/contracts";
import { Cause, Deferred, Duration, Effect } from "effect";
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
 * failure (socket drop, timeout) flips to `disconnected` at once and retries every 2 s.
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
        // The protocol would quietly redial a dropped socket between probes; a drop must
        // show as `disconnected` (a restarted server is a different server), so it ends
        // the session instead.
        const dropped = yield* Deferred.make<void>();
        const client = yield* rpcClient(
          config,
          Deferred.succeed(dropped, undefined).pipe(Effect.asVoid),
        );
        const ask = client.GetAppInfo({}).pipe(Effect.timeout(CALL_TIMEOUT));
        const probe = Effect.gen(function* () {
          for (;;) {
            const info = yield* ask;
            setState({ status: "connected", info });
            yield* Effect.sleep(RECONNECT_EVERY);
          }
        });
        const onDrop = Deferred.await(dropped).pipe(
          Effect.andThen(Effect.sync(() => console.warn("[aftermath] server connection closed"))),
        );
        yield* Effect.raceFirst(probe, onDrop);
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

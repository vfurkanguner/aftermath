import { AftermathRpcs } from "@aftermath/contracts";
import { Cause, Deferred, Duration, Effect } from "effect";
import { rpcClient } from "@/rpc/client";

const RECONNECT_EVERY = Duration.seconds(2);

const makeClient = (onDrop: Effect.Effect<void>) =>
  rpcClient(window.aftermath ?? { serverUrl: "", token: "" }, onDrop, AftermathRpcs);
export type ChatClient = Effect.Success<ReturnType<typeof makeClient>>;

export type CallResult<A, E> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: E | { readonly _tag: "Disconnected" } };

type Listener = (client: ChatClient) => Effect.Effect<unknown, unknown>;
interface Registration {
  readonly run: Listener;
  fiber: { interruptUnsafe: () => unknown } | null;
}

const redact = (text: string): string => text.replace(/token=[^&\s"')]+/g, "token=<redacted>");

const registrations = new Set<Registration>();
let current: ChatClient | null = null;
let started = false;

const launch = (reg: Registration, client: ChatClient): void => {
  reg.fiber = Effect.runFork(
    reg.run(client).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => console.warn("[aftermath] stream ended:", redact(Cause.pretty(cause)))),
      ),
    ),
  );
};

const stopAll = (): void => {
  for (const reg of registrations) {
    reg.fiber?.interruptUnsafe();
    reg.fiber = null;
  }
};

/**
 * Run `run` on every (re)connect; it is interrupted when the socket drops and
 * started again on the next connection. Returns a disposer.
 */
export const onConnected = (run: Listener): (() => void) => {
  const reg: Registration = { run, fiber: null };
  registrations.add(reg);
  if (current) launch(reg, current);
  return () => {
    reg.fiber?.interruptUnsafe();
    registrations.delete(reg);
  };
};

/** Run one call on the live client; a missing or dropped connection is `Disconnected`. */
export const call = <A, E>(
  f: (client: ChatClient) => Effect.Effect<A, E>,
): Promise<CallResult<A, E>> => {
  const client = current;
  if (!client) return Promise.resolve({ ok: false, error: { _tag: "Disconnected" } });
  return Effect.runPromise(
    f(client).pipe(
      Effect.match({
        onSuccess: (value): CallResult<A, E> => ({ ok: true, value }),
        onFailure: (error): CallResult<A, E> => ({ ok: false, error }),
      }),
      Effect.catchCause(() =>
        Effect.succeed<CallResult<A, E>>({ ok: false, error: { _tag: "Disconnected" } }),
      ),
    ),
  );
};

const session = Effect.scoped(
  Effect.gen(function* () {
    const dropped = yield* Deferred.make<void>();
    const client = yield* makeClient(Deferred.succeed(dropped, undefined).pipe(Effect.asVoid));
    current = client;
    for (const reg of registrations) launch(reg, client);
    yield* Deferred.await(dropped);
  }),
);

/** Starts the single long-lived connection (idempotent); reconnects every 2 s. */
export const startConnection = (): void => {
  if (started || !window.aftermath) return;
  started = true;
  Effect.runFork(
    Effect.gen(function* () {
      for (;;) {
        yield* session.pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() =>
              console.warn("[aftermath] chat connection failed:", redact(Cause.pretty(cause))),
            ),
          ),
        );
        current = null;
        stopAll();
        yield* Effect.sleep(RECONNECT_EVERY);
      }
    }),
  );
};

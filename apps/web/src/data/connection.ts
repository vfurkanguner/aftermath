import { AftermathRpcs } from "@aftermath/contracts";
import { Cause, Deferred, Duration, Effect } from "effect";
import { type AftermathConfig, rpcClient } from "@/rpc/client";

const RECONNECT_EVERY = Duration.seconds(2);

const makeClient = (config: AftermathConfig, onDrop: Effect.Effect<void>) =>
  rpcClient(config, onDrop, AftermathRpcs);
export type ChatClient = Effect.Success<ReturnType<typeof makeClient>>;

export type CallResult<A, E> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: E | { readonly _tag: "Disconnected" } };

type Listener = (client: ChatClient) => Effect.Effect<unknown, unknown>;
interface Registration {
  readonly run: Listener;
  fiber: { interruptUnsafe: () => unknown } | null;
}

/** The failure's tag or name only: a cause's text can carry payloads. */
const causeTag = (cause: Cause.Cause<unknown>): string => {
  const e: unknown = Cause.squash(cause);
  if (typeof e === "object" && e !== null) {
    if ("_tag" in e) return String((e as { _tag: unknown })._tag);
    if (e instanceof Error) return e.name;
  }
  return "unknown";
};

const registrations = new Set<Registration>();
let current: ChatClient | null = null;
let started = false;

const launch = (reg: Registration, client: ChatClient): void => {
  reg.fiber = Effect.runFork(
    Effect.gen(function* () {
      for (;;) {
        const failure = yield* reg.run(client).pipe(
          Effect.as(null),
          Effect.catchCause((cause) => Effect.succeed(causeTag(cause))),
        );
        // Done, or the socket is gone (the session loop owns reconnecting).
        if (failure === null || current !== client) return;
        if (failure === "NotFound") return;
        console.warn("[aftermath] stream failed:", failure);
        yield* Effect.sleep(RECONNECT_EVERY);
        if (current !== client) return;
      }
    }),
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

const session = (config: AftermathConfig) =>
  Effect.scoped(
    Effect.gen(function* () {
      const dropped = yield* Deferred.make<void>();
      const client = yield* makeClient(
        config,
        Deferred.succeed(dropped, undefined).pipe(Effect.asVoid),
      );
      current = client;
      for (const reg of registrations) launch(reg, client);
      yield* Deferred.await(dropped);
      // Before the scope closes, so streams do not log the socket error.
      current = null;
      stopAll();
    }),
  );

/** Starts the single long-lived connection (idempotent); reconnects every 2 s. */
export const startConnection = (): void => {
  const config = window.aftermath;
  if (started || !config) return;
  started = true;
  Effect.runFork(
    Effect.gen(function* () {
      for (;;) {
        yield* session(config).pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() =>
              console.warn("[aftermath] chat connection failed:", causeTag(cause)),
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

import { AppRpcs, remoteBasePath, RPC_PATH, TOKEN_QUERY_PARAM } from "@aftermath/contracts";
import { Duration, Effect, Layer } from "effect";
import { type Rpc, RpcClient, type RpcGroup, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

export interface AftermathConfig {
  readonly serverUrl: string;
  readonly token: string;
  /** The path the RPC and cap routes sit under: `""` for this Mac's own server; absent: `remoteBase()`. */
  readonly base?: string;
  /** The RPC route under `base` (`/rpc`; a host's window's own RPCs are `/local`). */
  readonly path?: string;
}

/**
 * Where this window's routes sit on its own server: `/remote/<hostId>` in a paired host's window
 * (the server proxies them to the host, signed), `""` in this Mac's own window.
 */
export const remoteBase = (): string => {
  const remote = typeof window === "undefined" ? undefined : window.aftermathRemote;
  return remote === undefined ? "" : remoteBasePath(remote.hostId);
};

/**
 * `ws://127.0.0.1:port/rpc?token=...` from the preload's `serverUrl` (already `ws://…/rpc`); in a
 * paired host's window `ws://127.0.0.1:port/remote/<hostId>/rpc?token=...` (`base` overrides).
 */
export const rpcUrl = ({ serverUrl, token, base: configBase, path }: AftermathConfig, base: string = configBase ?? remoteBase()): string => {
  const url = new URL(`${base}${path ?? RPC_PATH}`, serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set(TOKEN_QUERY_PARAM, token);
  return url.toString();
};

const OPEN_TIMEOUT = Duration.seconds(3);

/**
 * Effect RPC client over a browser WebSocket. Scoped: the socket lives for
 * the enclosing scope. Transient-error retries are off so a dead server fails
 * the call and the caller owns the reconnect policy. `onDisconnect` runs each time
 * the socket closes or fails to open, so a drop is seen at once, not on the next call.
 * `onConnect` runs once the socket is open (not when the client object is built).
 */
const buildClient = <Rpcs extends Rpc.Any>(
  config: AftermathConfig,
  onDisconnect: Effect.Effect<void>,
  group: RpcGroup.RpcGroup<Rpcs>,
  onConnect: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const protocol = RpcClient.layerProtocolSocket({ retryTransientErrors: false }).pipe(
      Layer.provide(Socket.layerWebSocket(rpcUrl(config), { openTimeout: OPEN_TIMEOUT })),
      Layer.provide(Socket.layerWebSocketConstructorGlobal),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(
        Layer.succeed(RpcClient.ConnectionHooks, { onConnect, onDisconnect }),
      ),
    );
    // Build the protocol into the CALLER's scope. `Effect.provide(layer)` would
    // build it in a private scope that closes as soon as `make` returns, which
    // interrupts the protocol's forked socket loop before it ever dials.
    const context = yield* Layer.build(protocol);
    return yield* RpcClient.make(group).pipe(Effect.provideContext(context));
  });

type ClientEffect<Rpcs extends Rpc.Any> = ReturnType<typeof buildClient<Rpcs>>;

/** The `AppRpcs` client unless a group is passed. */
export function rpcClient(
  config: AftermathConfig,
  onDisconnect?: Effect.Effect<void>,
): ClientEffect<RpcGroup.Rpcs<typeof AppRpcs>>;
export function rpcClient<Rpcs extends Rpc.Any>(
  config: AftermathConfig,
  onDisconnect: Effect.Effect<void>,
  group: RpcGroup.RpcGroup<Rpcs>,
  onConnect?: Effect.Effect<void>,
): ClientEffect<Rpcs>;
export function rpcClient(
  config: AftermathConfig,
  onDisconnect: Effect.Effect<void> = Effect.void,
  group: unknown = AppRpcs,
  onConnect: Effect.Effect<void> = Effect.void,
) {
  return buildClient(config, onDisconnect, group as RpcGroup.RpcGroup<never>, onConnect) as never;
}

/** Never let the per-launch token reach a log line. */
export const redact = (text: string): string =>
  text.replace(/token=[^&\s"')]+/g, "token=<redacted>");

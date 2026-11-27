import { AppRpcs, RPC_PATH, TOKEN_QUERY_PARAM } from "@aftermath/contracts";
import { Duration, Effect, Layer } from "effect";
import { type Rpc, RpcClient, type RpcGroup, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

export interface AftermathConfig {
  readonly serverUrl: string;
  readonly token: string;
}

/** `ws://127.0.0.1:port/rpc?token=...` from the preload's `serverUrl` (already `ws://…/rpc`). */
export const rpcUrl = ({ serverUrl, token }: AftermathConfig): string => {
  const url = new URL(RPC_PATH, serverUrl);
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
 */
export const rpcClient = <Rpcs extends Rpc.Any = RpcGroup.Rpcs<typeof AppRpcs>>(
  config: AftermathConfig,
  onDisconnect: Effect.Effect<void> = Effect.void,
  group: RpcGroup.RpcGroup<Rpcs> = AppRpcs as unknown as RpcGroup.RpcGroup<Rpcs>,
) =>
  Effect.gen(function* () {
    const protocol = RpcClient.layerProtocolSocket({ retryTransientErrors: false }).pipe(
      Layer.provide(Socket.layerWebSocket(rpcUrl(config), { openTimeout: OPEN_TIMEOUT })),
      Layer.provide(Socket.layerWebSocketConstructorGlobal),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(
        Layer.succeed(RpcClient.ConnectionHooks, { onConnect: Effect.void, onDisconnect }),
      ),
    );
    // Build the protocol into the CALLER's scope. `Effect.provide(layer)` would
    // build it in a private scope that closes as soon as `make` returns, which
    // interrupts the protocol's forked socket loop before it ever dials.
    const context = yield* Layer.build(protocol);
    return yield* RpcClient.make(group).pipe(Effect.provideContext(context));
  });

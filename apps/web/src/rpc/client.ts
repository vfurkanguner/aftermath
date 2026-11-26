import { AppRpcs, RPC_PATH, TOKEN_QUERY_PARAM } from "@aftermath/contracts";
import { Duration, Effect, Layer } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

export interface AftermathConfig {
  readonly serverUrl: string;
  readonly token: string;
}

/** `ws://host:port/rpc?token=...` from the preload-injected http origin. */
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
 * the call and the caller owns the reconnect policy.
 */
export const rpcClient = (config: AftermathConfig) =>
  RpcClient.make(AppRpcs).pipe(
    Effect.provide(
      RpcClient.layerProtocolSocket({ retryTransientErrors: false }).pipe(
        Layer.provide(Socket.layerWebSocket(rpcUrl(config), { openTimeout: OPEN_TIMEOUT })),
        Layer.provide(Socket.layerWebSocketConstructorGlobal),
        Layer.provide(RpcSerialization.layerJson),
      ),
    ),
  );

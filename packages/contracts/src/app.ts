import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

export const TOKEN_QUERY_PARAM = "token";
export const RPC_PATH = "/rpc";

export const AppInfo = Schema.Struct({
  version: Schema.String,
  serverStartedAt: Schema.String,
  dataDir: Schema.String,
  pid: Schema.Int,
});
export type AppInfo = typeof AppInfo.Type;

/** Numbers only: no path, id or env. Loop delays are in milliseconds. */
export const ServerStats = Schema.Struct({
  loopDelayMaxMs: Schema.Finite,
  loopDelayP99Ms: Schema.Finite,
  heapUsedBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  rssBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  terminals: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type ServerStats = typeof ServerStats.Type;

export const AppRpcs = RpcGroup.make(
  Rpc.make("GetAppInfo", { payload: {}, success: AppInfo }),
  /** Always on and token-guarded; `reset: true` resets the loop-delay histogram after reading it. */
  Rpc.make("GetServerStats", {
    payload: { reset: Schema.optionalKey(Schema.Boolean) },
    success: ServerStats,
  }),
);

export const SERVER_READY = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ready"), port: Schema.Int }),
  Schema.Struct({ type: Schema.Literal("failed"), message: Schema.String }),
]);
export type SERVER_READY = typeof SERVER_READY.Type;

/**
 * First message the desktop main sends a utilityProcess server over `parentPort`.
 * The token never travels through env or argv; `port`, when set, is bound instead
 * of a random one (a respawned server keeps its predecessor's port).
 */
export const SERVER_CONFIG = Schema.Struct({
  type: Schema.Literal("config"),
  token: Schema.String,
  port: Schema.optionalKey(Schema.Int),
});
export type SERVER_CONFIG = typeof SERVER_CONFIG.Type;

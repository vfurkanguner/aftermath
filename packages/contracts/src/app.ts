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

export const AppRpcs = RpcGroup.make(Rpc.make("GetAppInfo", { payload: {}, success: AppInfo }));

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

import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

export const TOKEN_QUERY_PARAM = "token";
export const RPC_PATH = "/rpc";

export const AppInfo = Schema.Struct({
  version: Schema.String,
  serverStartedAt: Schema.String,
  dataDir: Schema.String,
  pid: Schema.Number,
});
export type AppInfo = typeof AppInfo.Type;

export const AppRpcs = RpcGroup.make(Rpc.make("GetAppInfo", { payload: {}, success: AppInfo }));

export const SERVER_READY = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ready"), port: Schema.Number }),
  Schema.Struct({ type: Schema.Literal("failed"), message: Schema.String }),
]);
export type SERVER_READY = typeof SERVER_READY.Type;

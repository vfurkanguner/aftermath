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
 * Which build a process belongs to. `packaged` is the shipped `.app`: its data lives in
 * `Aftermath` and every test switch is inert. `dev` is an unpackaged run: its data lives in
 * `Aftermath Dev` (or `AFTERMATH_DATA_DIR`).
 */
export const PROFILES = ["packaged", "dev"] as const;
export type Profile = (typeof PROFILES)[number];

/**
 * First message the desktop main sends a utilityProcess server over `parentPort`.
 * The token never travels through env or argv; `port`, when set, is bound instead
 * of a random one (a respawned server keeps its predecessor's port). `dataDir` and
 * `profile` win over the server's own env; a server told no profile treats itself as packaged.
 */
export const SERVER_CONFIG = Schema.Struct({
  type: Schema.Literal("config"),
  token: Schema.String,
  port: Schema.optionalKey(Schema.Int),
  dataDir: Schema.optionalKey(Schema.String),
  profile: Schema.optionalKey(Schema.Literals(PROFILES)),
});
export type SERVER_CONFIG = typeof SERVER_CONFIG.Type;

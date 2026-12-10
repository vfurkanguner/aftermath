import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { BROWSER_OPS } from "./browser.js";
import { NotificationId, NotifyBody, NotifyTitle } from "./notify.js";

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
  /**
   * Always on and token-guarded. The loop delay is measured only between calls: `reset: true`
   * starts a fresh loop-delay window after reading, a call without it ends the window (an idle
   * server keeps no histogram timer running). Never armed: the loop delay reads 0.
   */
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
/** In a data dir: names the profile that owns it; its whole content is one of `PROFILES`. */
export const PROFILE_MARKER = ".aftermath-profile";
/** In a data dir: the SQLite database. */
export const DB_FILE = "aftermath.db";
/** The packaged app's data dir under `~/Library/Application Support` (spec §7.3). */
export const DATA_DIR_NAME = "Aftermath";
/** An unpackaged build's default data dir, next to the packaged one and never inside it. */
export const DEV_DATA_DIR_NAME = "Aftermath Dev";
/** In a data dir: Electron's `userData`, `sessionData` and crash dumps (created before the server boots). */
export const ELECTRON_PROFILE_DIR = "electron";
/** Symlinks followed by `canonicalDir` before it gives up on a loop. */
const MAX_LINK_HOPS = 40;
/**
 * The canonical spelling of `p` for "is this the same folder" checks: the deepest existing
 * ancestor goes through `realpath` (symlinks, `..`), the rest is appended, and the result is
 * lower-cased because APFS is case-insensitive by default. Callers pass node's path functions
 * and `realpathSync.native`, so this module stays free of node imports (the web bundle reads it).
 */
export const canonicalDir = (
  p: string,
  fs: {
    readonly resolve: (...parts: string[]) => string;
    readonly dirname: (p: string) => string;
    readonly join: (...parts: string[]) => string;
    readonly realpath: (p: string) => string;
    /** A symlink's target, or throws; follows a dangling link to where it points. */
    readonly readlink: (p: string) => string;
  },
): string => {
  let head = fs.resolve(p);
  const tail: string[] = [];
  for (let hops = 0; ; ) {
    try {
      return fs.join(fs.realpath(head), ...tail.reverse()).toLowerCase();
    } catch {
      if (hops < MAX_LINK_HOPS) {
        try {
          head = fs.resolve(fs.dirname(head), fs.readlink(head));
          hops++;
          continue;
        } catch {
          // Not a symlink: walk up.
        }
      }
      const parent = fs.dirname(head);
      if (parent === head) return fs.resolve(p).toLowerCase();
      tail.push(head.slice(parent.length).replace(/^[\\/]+/, ""));
      head = parent;
    }
  }
};

/** In a data dir: the desktop's Keychain ciphertexts (the data key, the Google client); never data the server reads. */
export const KEYCHAIN_DIR = "keychain";
/** The data key's length: an AES-256 key. */
export const DATA_KEY_BYTES = 32;
/** The owner's Google OAuth client (a Desktop-type client: id and secret). */
export const GoogleClient = Schema.Struct({ clientId: Schema.String, clientSecret: Schema.String });
/**
 * MCP servers (Settings, per project): the secret env and header values of Aftermath-managed
 * servers, by `<server id>/<env|header>/<key>`. Held by the desktop main in the Keychain, handed to
 * the server at start and rewritten whole on every change; never on disk in the clear, in the
 * database or in a log line.
 */
export const McpSecrets = Schema.Record(Schema.String, Schema.String);
export type McpSecrets = typeof McpSecrets.Type;
/** The longest client id or secret Settings → Sign-in accepts (Google's are far shorter). */
export const GOOGLE_CLIENT_FIELD_MAX = 512;
export type GoogleClient = typeof GoogleClient.Type;
/**
 * Sign in with Apple (amendment 2026-12-10): the Services ID, Team ID, Key ID, the `.p8` key (PKCS#8
 * PEM) and the owner's relay return URL (`https://…/apple/callback`). Keychain-held; memory only.
 */
export const AppleClient = Schema.Struct({
  servicesId: Schema.String,
  teamId: Schema.String,
  keyId: Schema.String,
  privateKey: Schema.String,
  returnUrl: Schema.String,
});
export type AppleClient = typeof AppleClient.Type;
/** The longest `.p8` key Settings accepts (a P-256 PKCS#8 PEM is about 250 characters). */
export const APPLE_KEY_MAX = 4096;
/** Email magic links (amendment 2026-12-10): Cloudflare Email Sending. The token is Keychain-held; memory only. */
export const EmailSender = Schema.Struct({ accountId: Schema.String, apiToken: Schema.String, from: Schema.String });
export type EmailSender = typeof EmailSender.Type;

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
  /** Remote access: the Keychain-held data key (`DATA_KEY_BYTES` bytes, base64) that seals secrets at rest. */
  dataKey: Schema.optionalKey(Schema.String),
  /** Remote access: the owner's Google OAuth client, from the Keychain; the server keeps it in memory only. */
  googleClient: Schema.optionalKey(GoogleClient),
  /** Sign in with Apple's client, from the Keychain; memory only. */
  appleClient: Schema.optionalKey(AppleClient),
  /** Magic links' Cloudflare sender, from the Keychain; memory only. */
  emailSender: Schema.optionalKey(EmailSender),
  /** MCP servers (Settings, per project): the managed servers' secret values, from the Keychain; memory only. */
  mcpSecrets: Schema.optionalKey(McpSecrets),
});
export type SERVER_CONFIG = typeof SERVER_CONFIG.Type;

/**
 * Server → desktop main over the same `parentPort` (phase 9, ruling 1): show or close a
 * notification. Text is built by the server's fixed copy only and length-checked here.
 */
export const SERVER_TO_SHELL = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("notify"),
    notificationId: NotificationId,
    title: NotifyTitle,
    body: NotifyBody,
    silent: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("notify-close"), notificationId: NotificationId }),
  /** Keep the Mac from idle-sleeping (`on`), or let it sleep again: the server decides when. */
  Schema.Struct({ type: Schema.Literal("keep-awake"), on: Schema.Boolean }),
  /**
   * The browser pane (spec 2026-12-07): an `aftermath-browser` tool call for the chat `chatKey`'s
   * browser; the main answers with one `browser-result` of the same `id`. `allowlist`: the agent
   * allowlist as it is now (a click that navigates off it is undone and refused). `tabCap`: the
   * most browser tabs the chat may hold.
   */
  Schema.Struct({
    type: Schema.Literal("browser-command"),
    id: Schema.String,
    chatKey: Schema.String,
    projectId: Schema.String,
    op: Schema.Literals(BROWSER_OPS),
    args: Schema.Record(Schema.String, Schema.String),
    allowlist: Schema.Array(Schema.String),
    tabCap: Schema.Number,
  }),
  /** MCP servers: the managed servers' secrets changed; the main keeps all of them in the Keychain. */
  Schema.Struct({ type: Schema.Literal("mcp-secrets"), values: McpSecrets }),
]);
export type SERVER_TO_SHELL = typeof SERVER_TO_SHELL.Type;

/** Desktop main → server over `parentPort`, after `SERVER_CONFIG`: window state, clicks and closes. */
export const SHELL_TO_SERVER = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("window-state"),
    focused: Schema.Boolean,
    visible: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("notification-click"), notificationId: NotificationId }),
  /** The notification is gone (dismissed, closed, evicted or refused by the OS): its click target is released. */
  Schema.Struct({ type: Schema.Literal("notification-closed"), notificationId: NotificationId }),
  /** The owner saved a Google OAuth client in Settings → Sign-in (held in memory only). */
  Schema.Struct({
    type: Schema.Literal("google-client"),
    clientId: Schema.String,
    clientSecret: Schema.String,
  }),
  /** The owner cleared it. */
  Schema.Struct({ type: Schema.Literal("google-client-cleared") }),
  /** The owner saved (or cleared) Sign in with Apple's client. */
  Schema.Struct({ type: Schema.Literal("apple-client"), client: AppleClient }),
  Schema.Struct({ type: Schema.Literal("apple-client-cleared") }),
  /** The owner saved (or cleared) the magic links' Cloudflare sender. */
  Schema.Struct({ type: Schema.Literal("email-sender"), sender: EmailSender }),
  Schema.Struct({ type: Schema.Literal("email-sender-cleared") }),
  /** C1 §5: Electron `powerMonitor`: the Mac is going to sleep, or woke up. */
  Schema.Struct({ type: Schema.Literal("power"), event: Schema.Literals(["suspend", "resume"]) }),
  /**
   * The main's answer to `mcp-secrets`: whether the Keychain saved them. `false` (the Keychain is
   * locked or refused): the values last only until the server stops, and Settings says so.
   */
  Schema.Struct({ type: Schema.Literal("mcp-secrets-kept"), kept: Schema.Boolean }),
  /** The browser pane: the answer to the `browser-command` of `id` (`ok: false`: `text` says why). */
  Schema.Struct({
    type: Schema.Literal("browser-result"),
    id: Schema.String,
    ok: Schema.Boolean,
    text: Schema.String,
    /** A screenshot, PNG, base64. */
    image: Schema.optionalKey(Schema.String),
    /** The page's URL after the op, when there is a page. */
    url: Schema.optionalKey(Schema.String),
  }),
]);
export type SHELL_TO_SERVER = typeof SHELL_TO_SERVER.Type;

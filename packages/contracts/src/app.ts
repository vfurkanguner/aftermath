import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { BackgroundState } from "./background.js";
import { BROWSER_OPS } from "./browser.js";
import { NotificationId, NotifyBody, NotifyTitle, ShellEvent } from "./notify.js";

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
/** The packaged app's data dir in the system's folder for app data (`appFolders`; spec §7.3). */
export const DATA_DIR_NAME = "Aftermath";
/** Where this system keeps an app's data and its logs; `join` is node's, as this module imports none. */
export const appFolders = (
  platform: string,
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  join: (...parts: string[]) => string,
): { readonly data: string; readonly logs: string } => {
  if (platform === "darwin") return { data: join(home, "Library", "Application Support"), logs: join(home, "Library", "Logs") };
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || join(home, "AppData", "Local");
    return { data: local, logs: join(local, "Aftermath Logs") };
  }
  // The XDG rule: a relative value counts as unset.
  const xdg = (name: string, ...fallback: string[]): string => (env[name]?.startsWith("/") ? env[name] : join(home, ...fallback));
  return { data: xdg("XDG_DATA_HOME", ".local", "share"), logs: xdg("XDG_STATE_HOME", ".local", "state") };
};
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

/** In a data dir: the desktop's Keychain ciphertexts (the data key, the account token); never data the server reads. */
export const KEYCHAIN_DIR = "keychain";
/** The data key's length: an AES-256 key. */
export const DATA_KEY_BYTES = 32;
/**
 * MCP servers (Settings, per project): the secret env and header values of Aftermath-managed
 * servers, by `<server id>/<env|header>/<key>`. Held by the desktop main in the Keychain, handed to
 * the server at start and rewritten whole on every change; never on disk in the clear, in the
 * database or in a log line.
 */
export const McpSecrets = Schema.Record(Schema.String, Schema.String);
export type McpSecrets = typeof McpSecrets.Type;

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
  /**
   * Account sign-in (spec 2026-12-11): the auth Worker's https URL (`AFTERMATH_AUTH_URL`, baked into
   * the build; the runtime env wins). Absent: no account sign-in anywhere in the app.
   */
  authUrl: Schema.optionalKey(Schema.String),
  /** The Worker refresh token of the account signed in here, from the Keychain; memory only. */
  accountToken: Schema.optionalKey(Schema.String),
  /** MCP servers (Settings, per project): the managed servers' secret values, from the Keychain; memory only. */
  mcpSecrets: Schema.optionalKey(McpSecrets),
});
export type SERVER_CONFIG = typeof SERVER_CONFIG.Type;

/** The sheet a page is printed on; lengths in inches. */
export const PrintPaper = Schema.Struct({
  width: Schema.Number,
  height: Schema.Number,
  landscape: Schema.Boolean,
  margin: Schema.Number,
  /** Page numbers at the foot of each page. */
  numbers: Schema.Boolean,
  /** The page's own `@page` size, when it sets one, wins. */
  own: Schema.Boolean,
});
export type PrintPaper = typeof PrintPaper.Type;
export const PRINT_A4: PrintPaper = { width: 8.27, height: 11.69, landscape: false, margin: 0.4, numbers: false, own: true };
export const PRINT_LETTER: PrintPaper = { ...PRINT_A4, width: 8.5, height: 11 };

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
    /** The chat's checkout: whose dev server a port means, where several hold it (a host's sandboxes). */
    folder: Schema.optionalKey(Schema.String),
    op: Schema.Literals(BROWSER_OPS),
    args: Schema.Record(Schema.String, Schema.String),
    allowlist: Schema.Array(Schema.String),
    tabCap: Schema.Number,
  }),
  /**
   * The answer to the `browser-route` ask of `id`. `route` null: the thread works on this machine, and
   * its tabs are any project's. Else it works on another one: its tabs have a session of their own for
   * that machine (`key`), whose every connection goes through the server's proxy. Not `ok`: not known,
   * and nothing may be loaded.
   */
  Schema.Struct({
    type: Schema.Literal("browser-route"),
    id: Schema.String,
    ok: Schema.Boolean,
    route: Schema.NullOr(Schema.Struct({ key: Schema.String, port: Schema.Number, username: Schema.String, password: Schema.String })),
  }),
  /** Makes a PDF of a page the server holds; the main answers with one `print-result` of the same `id`. */
  Schema.Struct({ type: Schema.Literal("print-page"), id: Schema.String, url: Schema.String, paper: PrintPaper }),
  /**
   * Makes a picture of a page the server holds, or of the element at `selector`; one `draw-result` of
   * the same `id` answers. No `height`: the page's own.
   */
  Schema.Struct({
    type: Schema.Literal("draw-page"),
    id: Schema.String,
    url: Schema.String,
    as: Schema.Literals(["png", "svg"]),
    width: Schema.Number,
    height: Schema.NullOr(Schema.Number),
    selector: Schema.NullOr(Schema.String),
    scale: Schema.Number,
    /** Nothing behind the page: a PNG is see-through where it draws nothing. */
    clear: Schema.optionalKey(Schema.Boolean),
  }),
  /** MCP servers: the managed servers' secrets changed; the main keeps all of them in the Keychain. */
  Schema.Struct({ type: Schema.Literal("mcp-secrets"), values: McpSecrets }),
  /**
   * Account sign-in: the Worker refresh token changed (a sign-in, a rotation) or ended (`null`: sign
   * out, revoked). The main keeps it in the Keychain and hands it back at the next start.
   */
  Schema.Struct({ type: Schema.Literal("account-token"), refreshToken: Schema.NullOr(Schema.String) }),
  /** AFT-657: what the menu bar item shows and what a quit would stop; sent whenever it changes. */
  Schema.Struct({ type: Schema.Literal("background-state"), state: BackgroundState }),
  /** AFT-657: the update's swap script is about to quit the app (`on`), or gave up: that quit is real. */
  Schema.Struct({ type: Schema.Literal("update-swap"), on: Schema.Boolean }),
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
  /** The browser pane is about to load a page for this thread: how may it? Answered by one `browser-route` of the same `id`. */
  Schema.Struct({ type: Schema.Literal("browser-route-ask"), id: Schema.String, threadId: Schema.String, projectId: Schema.String }),
  /** A person used a page of a thread that works on another machine (clicked, typed or scrolled in it). */
  Schema.Struct({ type: Schema.Literal("browser-used"), threadId: Schema.String }),
  /** The answer to the `print-page` of `id`: the PDF in base64, or null when the page could not be made one. */
  Schema.Struct({ type: Schema.Literal("print-result"), id: Schema.String, pdf: Schema.NullOr(Schema.String) }),
  /** The answer to the `draw-page` of `id`: a PNG in base64 or an SVG's text, or null when there is none. */
  Schema.Struct({ type: Schema.Literal("draw-result"), id: Schema.String, drawn: Schema.NullOr(Schema.String) }),
  /** AFT-657: a menu bar item: the page acts on it, now or once its window is open. */
  Schema.Struct({ type: Schema.Literal("open"), target: ShellEvent }),
  /** AFT-657: the menu bar's "Check for Updates…": a check now, its result as a notification. */
  Schema.Struct({ type: Schema.Literal("check-release") }),
  /** AFT-657: this Mac's window closed (`false`) or is open: terminals nobody views are kept while it is closed. */
  Schema.Struct({ type: Schema.Literal("window-open"), open: Schema.Boolean }),
]);
export type SHELL_TO_SERVER = typeof SHELL_TO_SERVER.Type;

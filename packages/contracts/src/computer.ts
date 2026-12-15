import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { APP_BUNDLE_ID } from "./app-identity.js";
import { DbError } from "./errors.js";

/*
 * Computer use (card 2026-12-11): in the owner's own chats, Claude may look at and operate other
 * Mac apps the owner approved one by one, through the in-process MCP server `aftermath-computer`.
 * Every app has a tier, fixed by its bundle id: browsers are read-only (screenshots only; Claude
 * uses Aftermath's own browser for the web), terminals and IDEs are click-only (no typing, no keys,
 * no menus: those run commands), every other app is full. A few apps are never granted at all
 * (Aftermath itself, System Settings, the keychain and password managers): with them Claude could
 * approve its own requests or widen its own access.
 */

export const COMPUTER_SERVER_NAME = "aftermath-computer";

export const COMPUTER_TIERS = ["read", "click", "full"] as const;
export type ComputerTier = (typeof COMPUTER_TIERS)[number];

/** What a tool does to an app; each needs at least one tier (`COMPUTER_ACTION_TIER`). */
export const COMPUTER_ACTIONS = ["screenshot", "windows", "click", "scroll", "right-click", "type", "key", "menu"] as const;
export type ComputerAction = (typeof COMPUTER_ACTIONS)[number];

export const COMPUTER_ACTION_TIER: Readonly<Record<ComputerAction, ComputerTier>> = {
  screenshot: "read",
  windows: "read",
  click: "click",
  scroll: "click",
  // A context menu is a menu (Paste, Services, Run…): never at the click tier.
  "right-click": "full",
  type: "full",
  key: "full",
  menu: "full",
};

const TIER_RANK: Readonly<Record<ComputerTier, number>> = { read: 0, click: 1, full: 2 };

/** Whether an app granted at `tier` may get `action`. */
export const tierAllows = (tier: ComputerTier, action: ComputerAction): boolean =>
  TIER_RANK[tier] >= TIER_RANK[COMPUTER_ACTION_TIER[action]];

/** A bundle id pattern: exact, or a prefix ending in `*`. Compared without case. */
const matches = (bundleId: string, pattern: string): boolean => {
  const id = bundleId.toLowerCase();
  const p = pattern.toLowerCase();
  return p.endsWith("*") ? id.startsWith(p.slice(0, -1)) : id === p;
};

/** Never granted: Claude could approve itself, change macOS permissions, or read secrets. */
export const COMPUTER_NEVER_APPS: ReadonlyArray<string> = [
  // Aftermath, its Electron helpers and its computer-use app; and an older install's ids.
  APP_BUNDLE_ID,
  `${APP_BUNDLE_ID}.*`,
  "local.aftermath.*",
  // A workspace (dev) build of Aftermath runs as stock Electron: the same app, the same risk.
  "com.github.Electron*",
  "com.apple.systempreferences",
  "com.apple.Settings*",
  "com.apple.keychainaccess",
  "com.apple.Passwords*",
  "com.apple.SecurityAgent",
  "com.apple.loginwindow",
  "com.1password.*",
  "com.agilebits.*",
  "com.bitwarden.*",
];

/** Read-only: Claude uses Aftermath's own browser for the web, never the owner's signed-in one. */
export const COMPUTER_BROWSER_APPS: ReadonlyArray<string> = [
  "com.apple.Safari*",
  "com.google.Chrome*",
  "org.chromium.Chromium",
  "org.mozilla.firefox*",
  "org.mozilla.nightly",
  "com.microsoft.edgemac*",
  "com.brave.Browser*",
  "company.thebrowser.*",
  "com.operasoftware.Opera*",
  "com.vivaldi.Vivaldi*",
  "app.zen-browser.zen",
  "com.kagi.kagimacOS",
  "ai.perplexity.comet",
];

/**
 * Click-only (left clicks and scrolling): typing, keys, a menu or a context menu there could run any
 * command. Terminals, IDEs and other coding agents' apps (a prompt typed there runs commands under
 * that app's own permissions and sandbox, not Aftermath's).
 */
export const COMPUTER_CLICK_ONLY_APPS: ReadonlyArray<string> = [
  // Terminals
  "com.apple.Terminal",
  "com.googlecode.iterm2",
  "dev.warp.*",
  "com.mitchellh.ghostty",
  "net.kovidgoyal.kitty",
  "org.alacritty",
  "io.alacritty",
  "com.github.wez.wezterm",
  "co.zeit.hyper",
  "dev.commandline.waveterm",
  // IDEs and editors
  "com.microsoft.VSCode*",
  "com.vscodium*",
  "com.todesktop.230313mzl4w4u92",
  "com.exafunction.windsurf",
  "com.apple.dt.Xcode",
  "com.jetbrains.*",
  "com.google.android.studio*",
  "dev.zed.Zed*",
  "com.sublimetext.*",
  "com.panic.Nova",
  "com.barebones.bbedit",
  // Coding agents' desktop apps
  "com.anthropic.claudefordesktop",
  "com.openai.chat",
  "com.openai.codex",
  "com.stablyai.orca",
  "com.t3tools.t3code",
];

/**
 * Read-only: a script runner runs whatever its window holds at one click (Script Editor's Run
 * button, a shortcut's play button), and the agent can put a program on the clipboard itself.
 */
export const COMPUTER_SCRIPT_RUNNER_APPS: ReadonlyArray<string> = [
  // File managers and launchers: a double-click opens (runs) any file or app, a `.command` included.
  "com.apple.finder",
  "com.cocoatech.PathFinder*",
  "com.binarynights.ForkLift*",
  "com.mac.utility.commander*",
  "com.marta.Marta*",
  "com.nuebling.mac.Commander-One*",
  "com.eltima.cmd1*",
  "com.apple.dock",
  "com.apple.Spotlight",
  "com.apple.launchpad.launcher",
  "com.apple.ScriptEditor2",
  "com.apple.ScriptEditor.id.*",
  "com.apple.Automator",
  "com.apple.shortcuts",
  "com.apple.Shortcuts",
  "com.latenightsw.ScriptDebugger*",
  "com.stairways.keyboardmaestro.*",
  "com.runningwithcrayons.Alfred*",
  "com.raycast.macos",
  "org.hammerspoon.Hammerspoon",
  "com.hegenberg.BetterTouchTool",
];

/** The tier an app gets, or `null` for an app that is never granted. */
export const computerTierOf = (bundleId: string): ComputerTier | null => {
  if (COMPUTER_NEVER_APPS.some((p) => matches(bundleId, p))) return null;
  if (COMPUTER_BROWSER_APPS.some((p) => matches(bundleId, p))) return "read";
  if (COMPUTER_SCRIPT_RUNNER_APPS.some((p) => matches(bundleId, p))) return "read";
  if (COMPUTER_CLICK_ONLY_APPS.some((p) => matches(bundleId, p))) return "click";
  return "full";
};

/** What each tier lets Claude do, as the access dialog and the tools say it. */
export const COMPUTER_TIER_COPY: Readonly<Record<ComputerTier, string>> = {
  read: "See only (screenshots): a browser, file manager or script runner",
  click: "See, left-click and scroll (no typing, menus or right-click): a terminal or IDE",
  full: "See, click, right-click, type and use menus",
};

/** A bundle id as macOS writes them. */
export const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9_-]+)+$/;
export const COMPUTER_ACCESS_MAX_APPS = 10;
export const COMPUTER_TYPE_MAX = 2000;
/** The longest side of a window screenshot, in pixels (the helper scales down to it). */
export const COMPUTER_SCREENSHOT_MAX = 1568;

/** The access request's tool: the approval gate always asks the owner, in every mode, never "always". */
export const COMPUTER_ACCESS_TOOL = `mcp__${COMPUTER_SERVER_NAME}__computer_request_access`;
/** Its one list argument: bundle ids, comma separated. */
export const COMPUTER_ACCESS_APPS_PARAM = "apps";
/** The owner's per-app answer, in the approval's `answers`: `{ [bundleId]: "allow" | "deny" }`. */
export const COMPUTER_ANSWER_ALLOW = "allow";

/**
 * The bundle ids an access request names (deduplicated, in order), as the gate and the dialog read
 * its input. Entries that are not bundle ids are dropped; past `COMPUTER_ACCESS_MAX_APPS` too.
 */
export const computerAccessApps = (input: unknown): ReadonlyArray<string> => {
  const raw = typeof input === "object" && input !== null ? (input as Record<string, unknown>)[COMPUTER_ACCESS_APPS_PARAM] : undefined;
  const parts = typeof raw === "string" ? raw.split(",") : Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const id = part.trim();
    if (!BUNDLE_ID.test(id) || id.length > 200 || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());
    out.push(id);
    if (out.length === COMPUTER_ACCESS_MAX_APPS) break;
  }
  return out;
};

/**
 * "Let Claude use other apps" (default off). Turning it on is when Aftermath asks macOS for Screen
 * Recording and Accessibility; off, no turn gets `aftermath-computer` and its tools refuse.
 */
export const COMPUTER_SETTINGS_KEY = "computer";
export const ComputerPrefs = Schema.Struct({
  claudeUsesApps: Schema.Boolean,
});
export type ComputerPrefs = typeof ComputerPrefs.Type;
export const COMPUTER_DEFAULTS: ComputerPrefs = { claudeUsesApps: false };

/** One app a chat may use, until the chat's grants end (a restart) or the owner revokes it. */
export const ComputerGrant = Schema.Struct({
  threadId: Schema.String,
  bundleId: Schema.String,
  tier: Schema.Literals(COMPUTER_TIERS),
  grantedAt: Schema.String,
});
export type ComputerGrant = typeof ComputerGrant.Type;

/** One audited action: which chat, which app, what, when, and whether it was done. */
export const ComputerAuditEntry = Schema.Struct({
  at: Schema.String,
  threadId: Schema.String,
  bundleId: Schema.String,
  action: Schema.String,
  ok: Schema.Boolean,
  detail: Schema.String,
});
export type ComputerAuditEntry = typeof ComputerAuditEntry.Type;

export const COMPUTER_AUDIT_SHOWN = 50;

export const ComputerUseState = Schema.Struct({
  grants: Schema.Array(ComputerGrant),
  /** The newest actions first, at most `COMPUTER_AUDIT_SHOWN`. */
  audit: Schema.Array(ComputerAuditEntry),
});
export type ComputerUseState = typeof ComputerUseState.Type;

/** The name macOS shows for the computer-use identity (System Settings › Privacy & Security). */
export const COMPUTER_USE_APP_NAME = "Aftermath Computer Use";

/**
 * macOS permissions of "Aftermath Computer Use" (never Aftermath's own). `available` false: this
 * build has no computer-use app, or it could not run on its own account.
 */
export const ComputerPermissions = Schema.Struct({
  available: Schema.Boolean,
  screenRecording: Schema.Boolean,
  accessibility: Schema.Boolean,
});
export type ComputerPermissions = typeof ComputerPermissions.Type;

export const ComputerRpcs = RpcGroup.make(
  /** The grants of every chat and the latest actions; emits on subscribe and on every change. */
  Rpc.make("WatchComputerUse", { payload: {}, success: ComputerUseState, error: DbError, stream: true }),
  /** Ends one chat's grant of one app at once (a no-op when it has none). */
  Rpc.make("RevokeComputerApp", { payload: { threadId: Schema.String, bundleId: Schema.String }, error: DbError }),
  /**
   * The computer-use app's permissions. `ask: true` (the owner just turned the feature on) shows
   * macOS's prompts for "Aftermath Computer Use"; otherwise they are only read.
   */
  Rpc.make("ComputerPermissions", { payload: { ask: Schema.Boolean }, success: ComputerPermissions, error: DbError }),
);

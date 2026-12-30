import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import {
  buildMcpOption,
  claudeAccountRecipe,
  isLoopbackTestApi,
  makeClaudeAdapter,
  replaySdkFrames,
  type CredentialSource,
  type TestApi,
} from "@aftermath/agent-claude";
import {
  ANTIGRAVITY_INFO,
  antigravityAccountRecipe,
  type AntigravitySignIn,
  makeAntigravityAdapter,
} from "@aftermath/agent-antigravity";
import { CODEX_INFO, codexAccountRecipe, makeCodexAdapter } from "@aftermath/agent-codex";
import { makeMoreAgentAdapter, MORE_AGENT_SPECS, moreAgentInfo, moreAgentRecipe } from "@aftermath/agent-cli";
import { MUSE_INFO, makeMuseAdapter, museAccountRecipe } from "@aftermath/agent-muse";
import { makeScriptedAdapter } from "@aftermath/agent-scripted";
import type {
  AccountContext,
  AccountMcpShare,
  AgentAdapter,
  AgentId,
  AgentInfo,
  SandboxPolicy,
} from "@aftermath/contracts";
import { MORE_AGENTS, type MoreAgent } from "@aftermath/contracts";
import { Context, Effect, Layer } from "effect";
import { ownMcpNames, resolveSharedMcp } from "../accounts/mcp-share.js";
import { suiteSandboxFor } from "../kanban/test-run.js";
import { GEMINI_DIR, realpathOrSelf } from "../sandbox/policy.js";
import { atOrUnder, sandboxedArgv } from "../sandbox/suite-sandbox.js";
import { agentChildHooks, endThreadTree } from "./agent-pids.js";

/**
 * What of `~/.gemini` a sandboxed `agy acp` child may touch. Everything agy runs (its shell and
 * edit tools) is confined with it, so this is also what a prompt-injected command could reach:
 * - read: agy's own folders (`antigravity-cli`: its skills, logs, history; `config`: its rules,
 *   skills list and MCP config), which it cannot start without. The rest of `~/.gemini` stays
 *   read-denied: the Gemini CLI's `oauth_creds.json`, `settings.json`, `GEMINI.md`, extensions.
 * - write: only agy's runtime state (`antigravity-cli/log`, `antigravity-cli/conversations`).
 *   Its settings, rules, skills, hooks, plugins and MCP config are never writable, so a sandboxed
 *   turn cannot plant a command or an allow rule that a later unsandboxed agy would honour.
 */
export const AGY_READ_DIRS = ["antigravity-cli", "config"] as const;
export const AGY_WRITE_DIRS = ["antigravity-cli/log", "antigravity-cli/conversations"] as const;

/**
 * Muse and agy resolve host names through the system resolver's socket (measured 2026-12-17 and
 * 2026-12-27: with every unix-socket connect denied, Muse's model stream retried forever and agy's
 * turns failed). The suite profile denies those connects (`docker.sock` and the like); this re-opens
 * only the DNS resolver's own socket, after that deny, so nothing else is reachable.
 */
export const DNS_RULE = '(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))';

/** The macOS login keychain file (its items stay encrypted, and each one's access list decides which app opens it). */
const LOGIN_KEYCHAIN = "Library/Keychains/login.keychain-db";

/**
 * What agy's Google login needs on macOS besides `DNS_RULE` (measured 2026-12-27: without both, every
 * sandboxed turn fails "not signed in"; owner ruling of that day, as Muse's):
 * - read only, the login keychain file, where agy keeps the login. The rest of `~/Library/Keychains`
 *   stays read-denied.
 * - that `~/.gemini/antigravity-unified-session` exists: an empty marker that sends agy to the
 *   keychain. Its metadata only; the rest of `~/.gemini` stays as `AGY_READ_DIRS` says.
 */
export const AGY_READ_PATHS = [LOGIN_KEYCHAIN] as const;
export const AGY_LOGIN_MARKER = "antigravity-unified-session";

/**
 * A sandboxed Antigravity turn: the whole `agy acp` child under the turn's policy (seatbelt on
 * macOS, bubblewrap on Linux), as a sandboxed suite runs; `~/.gemini` opened only as
 * `AGY_READ_DIRS` / `AGY_WRITE_DIRS` say. Null on any other platform: the turn is refused.
 */
export const confineAntigravity = (
  policy: SandboxPolicy,
  file: string,
  args: ReadonlyArray<string>,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): readonly [string, ReadonlyArray<string>] | null => {
  if (platform !== "darwin" && platform !== "linux") return null;
  const sandbox = suiteSandboxFor(antigravityPolicy(policy, home), platform);
  const marker = join(home, GEMINI_DIR, AGY_LOGIN_MARKER);
  const markers = [...new Set([marker, realpathOrSelf(marker)])].map((path) => `(literal ${JSON.stringify(path)})`).join(" ");
  return sandboxedArgv(
    sandbox.kind === "seatbelt" ? { ...sandbox, profile: `${sandbox.profile}\n${DNS_RULE}\n(allow file-read-metadata ${markers})` } : sandbox,
    file,
    args,
  );
};

/**
 * Where a sandboxed `muse acp` child may write: only Muse's runtime state, without which it
 * cannot open a session ("acquire writer lease: failed to create session lock directory"):
 * - `~/.local/share/muse`: its session store, index, locks, rewind and trace state. Its `skills`
 *   and `plugins` there stay read-only, so a sandboxed turn cannot plant one a later unsandboxed
 *   Muse would load.
 * - `~/Library/Application Support/muse` (macOS): its session-name authority.
 * - `~/.config/muse`: only the login's file and its lock, so the CLI can refresh an expiring
 *   login mid-turn. Its settings and trust lists stay read-only (no planted allow rule).
 */
export const MUSE_WRITE_PATHS = [
  ".local/share/muse/sessions",
  ".local/share/muse/session-index.db",
  ".local/share/muse/session-index.db-wal",
  ".local/share/muse/session-index.db-shm",
  ".local/share/muse/session-index.db-journal",
  ".local/share/muse/session-admission-locks",
  ".local/share/muse/session-server",
  ".local/share/muse/rewind-progress-v2",
  ".local/share/muse/local-tracing",
  ".local/share/muse/runtime",
  ".local/share/muse/crashes",
  ".local/share/muse/feature-config",
  ".local/share/muse/model-catalog",
  "Library/Application Support/muse",
  ".config/muse/auth.json",
  ".config/muse/.auth.json.lock",
] as const;

/**
 * What a sandboxed Muse reads inside read-denied paths:
 * - `~/.codex/skills`: it loads the other agents' user skills at session start and refuses to
 *   start when it cannot ("failed to read skill file at ~/.codex/skills: Operation not
 *   permitted"). Skills only, never Codex's login or config.
 * - the login keychain file: Muse keeps its Meta login there (`auth.json` says
 *   `"storage": "keychain"`), and the Security framework reads the file in the client process.
 *   Without it every sandboxed turn fails "log in to Muse before opening a session". Owner
 *   ruling 2026-12-17 (option A): only Muse turns, only `login.keychain-db`, read only; its items
 *   stay encrypted and each item's own access list still decides which app may open it. The
 *   rest of `~/Library/Keychains` stays read-denied.
 */
export const MUSE_READ_PATHS = [".codex/skills", LOGIN_KEYCHAIN] as const;

/** The turn's policy with Muse's runtime state (`MUSE_WRITE_PATHS`) writable and its skill reads re-opened. */
export const musePolicy = (policy: SandboxPolicy, home: string = homedir()): SandboxPolicy => {
  const spellings = (rel: string) => [...new Set([join(home, rel), realpathOrSelf(join(home, rel))])];
  return {
    ...policy,
    allowWrite: [...policy.allowWrite, ...MUSE_WRITE_PATHS.flatMap(spellings)],
    allowRead: [...policy.allowRead, ...MUSE_READ_PATHS.flatMap(spellings)],
  };
};

/**
 * A sandboxed Muse turn: the whole `muse acp` child under the turn's policy (seatbelt on macOS,
 * bubblewrap on Linux), as a sandboxed suite runs, with `MUSE_WRITE_PATHS` writable and, on
 * macOS, the DNS resolver's socket (`DNS_RULE`). Null on any other platform: the turn is
 * refused.
 */
export const confineMuse = (
  policy: SandboxPolicy,
  file: string,
  args: ReadonlyArray<string>,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): readonly [string, ReadonlyArray<string>] | null => {
  if (platform !== "darwin" && platform !== "linux") return null;
  const sandbox = suiteSandboxFor(musePolicy(policy, home), platform);
  return sandboxedArgv(sandbox.kind === "seatbelt" ? { ...sandbox, profile: `${sandbox.profile}\n${DNS_RULE}` } : sandbox, file, args);
};

/**
 * A sandboxed turn of one of the other CLIs (`agent-cli`): the whole child under the turn's policy,
 * as Muse's, with that agent's own sessions and login (`write`) opened and nothing else of its home.
 */
export const moreAgentPolicy = (id: MoreAgent, policy: SandboxPolicy, home: string = homedir()): SandboxPolicy => {
  const { write, writeFiles, secrets, keychain } = MORE_AGENT_SPECS[id];
  const spellings = (rel: string) => [...new Set([join(home, rel), realpathOrSelf(join(home, rel))])];
  return {
    ...policy,
    allowWrite: [...policy.allowWrite, ...[...write, ...writeFiles].flatMap(spellings)],
    allowRead: [...policy.allowRead, ...[...secrets, ...(keychain === true ? [LOGIN_KEYCHAIN] : [])].flatMap(spellings)],
  };
};

/**
 * Linux: the agent's own folder as a throwaway copy of itself (`MoreAgentSpec.home`), so the locks
 * and temporary files it makes there work and vanish with the turn. bubblewrap cannot allow a
 * file that does not exist yet, as seatbelt does.
 */
const scratchHomeArgs = (id: MoreAgent, home: string): string[] => {
  const spec = MORE_AGENT_SPECS[id];
  if (spec.home === undefined) return [];
  const dir = realpathOrSelf(join(home, spec.home));
  if (!existsSync(dir)) return [];
  const writable = [...spec.write, ...spec.writeFiles].map((rel) => join(dir, relative(spec.home!, rel)));
  return ["--tmpfs", dir, ...readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return [writable.includes(path) ? "--bind-try" : "--ro-bind-try", path, path];
  })];
};

/** What the agent makes on its first run: a sandboxed turn could not, in a read-only home. */
const makeFirstRunFiles = (id: MoreAgent, platform: NodeJS.Platform, home: string): void => {
  const { write, make = [], makeFiles = {} } = MORE_AGENT_SPECS[id];
  try {
    for (const rel of [...write, ...make]) {
      if (platform === "linux" && rel.startsWith("Library/")) continue;
      mkdirSync(join(home, rel), { recursive: true, mode: 0o700 });
    }
    for (const [rel, content] of Object.entries(makeFiles)) {
      if (!existsSync(join(home, rel))) writeFileSync(join(home, rel), content, { flag: "wx" });
    }
  } catch {
    // Its own start then says what is wrong with its folder.
  }
};

export const confineMoreAgent = (
  id: MoreAgent,
  policy: SandboxPolicy,
  file: string,
  args: ReadonlyArray<string>,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): readonly [string, ReadonlyArray<string>] | null => {
  if (platform !== "darwin" && platform !== "linux") return null;
  makeFirstRunFiles(id, platform, home);
  const sandbox = suiteSandboxFor(moreAgentPolicy(id, policy, home), platform);
  if (sandbox.kind === "bwrap") return sandboxedArgv({ ...sandbox, args: [...sandbox.args, ...scratchHomeArgs(id, home)] }, file, args);
  return sandboxedArgv({ ...sandbox, profile: `${sandbox.profile}\n${DNS_RULE}` }, file, args);
};

/** The turn's policy with `~/.gemini` opened for agy as `AGY_READ_DIRS` / `AGY_WRITE_DIRS` say. */
export const antigravityPolicy = (policy: SandboxPolicy, home: string = homedir()): SandboxPolicy => {
  const spellingsOf = (path: string) => [...new Set([path, realpathOrSelf(path)])];
  const spellings = (rel: string) => spellingsOf(join(home, GEMINI_DIR, rel));
  const gemini = spellings("");
  const writable = AGY_WRITE_DIRS.flatMap(spellings);
  // `~/.gemini` leaves the write denies only: writes there are then refused by the profile's
  // default (no write root is at or above the home folder) except under `AGY_WRITE_DIRS`; a
  // write deny on the whole folder would win over those (the later rule wins), so it cannot stay.
  // Its read deny stays, with agy's own folders re-opened inside it.
  return {
    allowWrite: [...policy.allowWrite, ...writable],
    denyWrite: policy.denyWrite.filter((path) => !gemini.some((dir) => atOrUnder(path, dir))),
    denyRead: [...new Set([...policy.denyRead, ...gemini])],
    allowRead: [...policy.allowRead, ...AGY_READ_DIRS.flatMap(spellings), ...AGY_READ_PATHS.flatMap((rel) => spellingsOf(join(home, rel)))],
  };
};

/**
 * An Antigravity account's sign-in as its sealed value holds it (`AgentKeys`): JSON of a Gemini
 * API key or a Vertex AI project; absent or unreadable: agy's own Google login.
 */
export const antigravitySignInOf = (opened: string | null): AntigravitySignIn => {
  if (opened === null) return { method: "google" };
  try {
    const value = JSON.parse(opened) as Record<string, unknown>;
    if (value["method"] === "gemini-api-key" && typeof value["apiKey"] === "string") return { method: "gemini-api-key", apiKey: value["apiKey"] };
    if (value["method"] === "vertex" && typeof value["project"] === "string" && typeof value["location"] === "string") {
      return { method: "vertex", project: value["project"], location: value["location"], apiKey: typeof value["apiKey"] === "string" ? value["apiKey"] : null };
    }
  } catch {
    // Not a sign-in: agy's own login.
  }
  return { method: "google" };
};

/** At most this many turns' credential sources wait to be taken (oldest dropped first). */
const CREDENTIAL_SOURCES_MAX = 256;

/** The one seam that maps an agent id to its adapter. */
export class AgentRegistry extends Context.Service<
  AgentRegistry,
  {
    readonly get: (id: AgentId) => AgentAdapter;
    readonly list: () => ReadonlyArray<AgentInfo>;
    /**
     * True when `claude` is the real adapter on the fake-API tier (server test mode, never
     * packaged). Chat refuses default-account turns in this mode; the adapter refuses them too.
     */
    readonly testApiMode: boolean;
    /**
     * The credential warning a turn's init frame reported (`notOwnLogin`; always false for the
     * default account), taken once: `undefined` when the turn reported none (older CLIs, a turn
     * that failed before init, scripted steps).
     */
    readonly takeCredentialWarning: (turnId: string) => boolean | undefined;
    /**
     * Where each non-default account's shared-MCP state goes after its turn resolved it (spec
     * §11.9): counts and a reason tag only. One listener (the account service, which is built on
     * top of this registry and so cannot be one of its dependencies); a later call replaces it.
     */
    readonly onMcpShare: (listener: (accountId: string, share: AccountMcpShare) => void) => void;
    /**
     * Codex as a second agent: where the Codex adapter gets an account's API key (sealed by
     * `CodexKeys`, opened at each app-server start); `null`: the CLI's own login. One source; a
     * later call replaces it. Absent: every Codex account uses its CLI login. Antigravity reads
     * its accounts' sign-in (sealed JSON, `antigravitySignInOf`) from the same source.
     */
    readonly setApiKeySource: (source: (account: AccountContext) => Promise<string | null>) => void;
    /** The CLI updater's gate: awaited before each turn of an agent whose CLI it replaces. */
    readonly setCliGate: (gate: (id: AgentId) => Promise<void>) => void;
  }
>()("aftermath/AgentRegistry") {}

export interface AgentRegistryOptions {
  /** `ServerConfig.testClaudeApi` (undefined when packaged): the fake-API tier's stand-in. */
  readonly testApi?: TestApi;
}

/**
 * Scripted (fixture replay) when `scriptedAgentDir` is set, the Agent SDK otherwise. With
 * `opts.testApi` (a loopback URL), `claude` is the REAL adapter on the fake-API tier even when
 * the scripted dir is set. `opts` is optional so `http.ts` compiles unchanged until it passes it.
 */
export const agentRegistryLayer = (
  scriptedAgentDir: string | undefined,
  opts: AgentRegistryOptions = {},
) =>
  Layer.effect(
    AgentRegistry,
    Effect.sync(() => {
      const warnings = new Map<string, boolean>();
      const onCredentialSource = (signal: CredentialSource): void => {
        warnings.delete(signal.turnId);
        if (warnings.size >= CREDENTIAL_SOURCES_MAX) {
          const oldest = warnings.keys().next().value;
          if (oldest !== undefined) warnings.delete(oldest);
        }
        warnings.set(signal.turnId, signal.notOwnLogin);
      };
      // Only a loopback URL turns the mode on; anything else is ignored (said so, never the URL).
      const testApi =
        opts.testApi !== undefined && isLoopbackTestApi(opts.testApi) ? opts.testApi : undefined;
      let mcpShareListener: ((accountId: string, share: AccountMcpShare) => void) | undefined;
      // A non-default account's turn only (the adapter never asks for the default account): the
      // default account's `~/.claude.json` servers, minus the names this account defines itself
      // (the precedence probe found the option beating the account's own server).
      const sharedMcpServers = async (account: AccountContext) => {
        if (account.configDir === null) return undefined;
        const shared = await resolveSharedMcp(homedir());
        const own = shared.count === 0 ? null : await ownMcpNames(account.configDir);
        const option = buildMcpOption(shared, own);
        try {
          mcpShareListener?.(account.id, {
            count: option === undefined ? 0 : Object.keys(option).length,
            dropped: shared.dropped,
            reason: shared.reason,
          });
        } catch {
          // A failing report never fails the turn.
        }
        return option;
      };
      if (opts.testApi !== undefined && testApi === undefined) {
        console.error("[server] agent claude: test api ignored (not loopback)");
      }
      const claude =
        testApi !== undefined
          ? makeClaudeAdapter({ ...agentChildHooks, endProcessTree: endThreadTree, testApi, onCredentialSource, sharedMcpServers })
          : scriptedAgentDir === undefined
            ? // Every `claude` child goes into `<dataDir>/agent-pids` (opened and swept at boot).
              makeClaudeAdapter({ ...agentChildHooks, endProcessTree: endThreadTree, onCredentialSource, sharedMcpServers })
            : // E2E only: SDK-frame fixtures replay raw SDK messages through the Claude mapping;
              // `echoOptions` runs the adapter's real option code with a capturing `query()`.
              makeScriptedAdapter(scriptedAgentDir, {
                sdkReplay: (ctx, frames) =>
                  replaySdkFrames(ctx, frames, { onCredentialSource, sharedMcpServers }),
                accountRecipe: claudeAccountRecipe,
              });
      const mode =
        testApi !== undefined ? "sdk (test api)" : scriptedAgentDir === undefined ? "sdk" : "scripted";
      console.error(`[server] agent claude: ${mode}`);
      // Codex: the real `codex app-server`, or (E2E) the scripted agent under Codex's name, so a
      // Codex chat or card replays the same fixtures. Its children go into `agent-pids` as Claude's.
      let apiKeySource: ((account: AccountContext) => Promise<string | null>) | undefined;
      let cliGate: ((id: AgentId) => Promise<void>) | undefined;
      const codex =
        scriptedAgentDir === undefined
          ? makeCodexAdapter({
              ...agentChildHooks,
              endProcessTree: endThreadTree,
              beforeSpawn: () => cliGate?.("codex") ?? Promise.resolve(),
              apiKey: (account) => apiKeySource?.(account) ?? Promise.resolve(null),
            })
          : makeScriptedAdapter(scriptedAgentDir, {
              info: { ...CODEX_INFO, scripted: true },
              accountRecipe: codexAccountRecipe,
            });
      // Antigravity: Google's own `agy acp` through the generic ACP client, or (E2E) the scripted
      // agent under Antigravity's name. Its children go into `agent-pids` as Claude's.
      const antigravity =
        scriptedAgentDir === undefined
          ? makeAntigravityAdapter({
              ...agentChildHooks,
              endProcessTree: endThreadTree,
              beforeSpawn: () => cliGate?.("antigravity") ?? Promise.resolve(),
              signIn: async (account) => antigravitySignInOf((await apiKeySource?.(account)) ?? null),
              confine: (policy, file, args) => confineAntigravity(policy, file, args),
            })
          : makeScriptedAdapter(scriptedAgentDir, {
              info: { ...ANTIGRAVITY_INFO, scripted: true },
              accountRecipe: antigravityAccountRecipe,
              // AFT-530: Antigravity has no clean way to suggest a next message (no suggestion in
              // ACP, no small model reachable through its account): its chats keep the placeholder.
              suggests: false,
            });
      // Muse: Meta's own `muse acp` through the generic ACP client, or (E2E) the scripted
      // agent under Muse's name. Its children go into `agent-pids` as Antigravity's.
      const muse =
        scriptedAgentDir === undefined
          ? makeMuseAdapter({
              ...agentChildHooks,
              endProcessTree: endThreadTree,
              confine: (policy, file, args) => confineMuse(policy, file, args),
            })
          : makeScriptedAdapter(scriptedAgentDir, {
              info: { ...MUSE_INFO, scripted: true },
              accountRecipe: museAccountRecipe,
              // As Antigravity's: no suggestion in ACP, so its chats keep the placeholder.
              suggests: false,
            });
      const more = Object.fromEntries(
        MORE_AGENTS.map((id) => [
          id,
          scriptedAgentDir === undefined
            ? makeMoreAgentAdapter(id, {
                ...agentChildHooks,
                endProcessTree: endThreadTree,
                confine: (policy, file, args) => confineMoreAgent(id, policy, file, args),
              })
            : makeScriptedAdapter(scriptedAgentDir, { info: { ...moreAgentInfo(id), scripted: true }, accountRecipe: moreAgentRecipe(id), suggests: false }),
        ]),
      ) as Record<MoreAgent, AgentAdapter>;
      const adapters: Record<AgentId, AgentAdapter> = { claude, codex, antigravity, muse, ...more };
      return AgentRegistry.of({
        get: (id) => adapters[id],
        list: () => Object.values(adapters).map((adapter) => adapter.info),
        testApiMode: testApi !== undefined,
        takeCredentialWarning: (turnId) => {
          const warning = warnings.get(turnId);
          warnings.delete(turnId);
          return warning;
        },
        onMcpShare: (listener) => {
          mcpShareListener = listener;
        },
        setApiKeySource: (source) => {
          apiKeySource = source;
        },
        setCliGate: (gate) => {
          cliGate = gate;
        },
      });
    }),
  );

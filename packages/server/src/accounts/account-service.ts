import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rm } from "node:fs/promises";
import { readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import {
  ACCOUNT_KIND_INFO,
  ACCOUNT_KINDS,
  ACCOUNT_NAME_MAX,
  ACCOUNTS_MAX,
  countsTowardAccountsMax,
  type Account,
  type AccountContext,
  AccountInvalid,
  type AccountKind,
  type AccountLink,
  type AccountIdentity,
  type AccountMcpShare,
  AccountNotFound,
  type AccountStatus,
  type AccountTerminalAction,
  canonicalDir,
  DEFAULT_CLAUDE_ACCOUNT_ID,
  DEFAULT_CODEX_ACCOUNT_ID,
  DEFAULT_ANTIGRAVITY_ACCOUNT_ID,
  DEFAULT_MUSE_ACCOUNT_ID,
  defaultAccountKey,
  SANDBOX_PATH_MAX,
  SANDBOX_SETTINGS_KEY,
  SHARED_SETUP_ENTRIES,
  type SharedSetupEntry,
  isMoreAgent,
  MORE_AGENTS,
  moreAgentAccountId,
  type MoreAgent,
} from "@aftermath/contracts";
import { agentOffered, detectInstalledAgents, onAgentsOffered } from "./detect-agents.js";
import { Context, Effect, Layer, Option, PubSub, Semaphore, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { AgentRegistry } from "../agents/registry.js";
import type { ServerConfig } from "../config.js";
import * as Accounts from "../db/accounts.js";
import type { AccountRow } from "../db/accounts.js";
import * as Settings from "../db/settings.js";
import { vertexKeyFileOf } from "../agent-credentials/service.js";
import { loginPathReady } from "../login-path.js";
import { CACHE_WRITE_DIRS, TEMP_WRITE_DIRS } from "../sandbox/policy.js";
import type { AccountCommand } from "../terminal/terminal-service.js";
import { authCommand, runAuthStatus, testSwitchesActive } from "./account-cli.js";
import { loginName } from "./mcp-share.js";
import { createLinks, linkStates, relink as relinkEntry } from "./setup-links.js";

/*
 * Agent accounts (spec §10.6 rulings 10-14). An account is `{ kind, name, config dir }`; the
 * service never stores a token, an email or a Keychain item name, and never reads inside a
 * config dir or `~/.claude` (only `lstat`, `mkdir`, `symlink`, `rename`, `readlink`, `realpath`).
 *
 * - Reads (`list`, `get`, `contextFor`, `defaultFor`, `configDirs`) are in memory: a turn start
 *   never reads the disk. The memory is loaded at boot and updated by every write.
 * - Writes are serialised by one lock: two `CreateAccount`s of one name cannot both pass the
 *   uniqueness check (the partial unique index is the backstop).
 * - `changes` emits after every write and never polls. Link states are recomputed on a
 *   subscribe and after a write only, never on a timer.
 * - A config dir is never deleted, not even when its account is removed.
 * - Logs carry reason tags and counts only: never a name or a path.
 */

/** Under the data dir: `accounts/<id>/config`, the managed config dirs (mode `0700`). */
export const ACCOUNTS_DIR = "accounts";
const CONFIG_SUBDIR = "config";
export const ACCOUNT_DIR_MODE = 0o700;
const ACCOUNT_ID_PREFIX = "acc-";
/** The seeded default account of each kind (migration `0009_accounts`). */
const SEEDED_DEFAULT: Record<AccountKind, string> = {
  claude: DEFAULT_CLAUDE_ACCOUNT_ID,
  codex: DEFAULT_CODEX_ACCOUNT_ID,
  antigravity: DEFAULT_ANTIGRAVITY_ACCOUNT_ID,
  muse: DEFAULT_MUSE_ACCOUNT_ID,
  ...(Object.fromEntries(MORE_AGENTS.map((kind) => [kind, moreAgentAccountId(kind)])) as Record<MoreAgent, string>),
};
const ROOT = "/";

/** The agent's default home (`~/.claude` for Claude): its shareable setup lives there. */
const agentHomeOf = (kind: AccountKind, home: string = homedir()): string =>
  join(home, ACCOUNT_KIND_INFO[kind].homeDir);

const log = (line: string): void => console.error(`[server] accounts: ${line}`);

export interface CreateAccountInput {
  readonly kind: AccountKind;
  readonly name: string;
  readonly configDir?: string | undefined;
  readonly shareSetup: boolean;
}

export interface AccountServiceShape {
  /** Live accounts, in creation order. */
  readonly list: () => Effect.Effect<ReadonlyArray<Account>>;
  /** Any account, removed ones included (their threads still name them). */
  readonly get: (id: string) => Effect.Effect<Account, AccountNotFound>;
  /** What a turn needs; a removed account fails `AccountInvalid{ removed }`. */
  readonly contextFor: (id: string) => Effect.Effect<AccountContext, AccountNotFound | AccountInvalid>;
  /** Settings' default account of `kind`; the seeded one when that is unset or unusable. */
  readonly defaultFor: (kind: AccountKind) => Effect.Effect<Account>;
  readonly create: (input: CreateAccountInput) => Effect.Effect<Account, AccountInvalid>;
  readonly rename: (id: string, name: string) => Effect.Effect<Account, AccountNotFound | AccountInvalid>;
  readonly setDefault: (kind: AccountKind, id: string) => Effect.Effect<void, AccountNotFound | AccountInvalid>;
  /** Soft: the row and the dir stay. The default account is refused `in-use`. */
  readonly remove: (id: string) => Effect.Effect<void, AccountNotFound | AccountInvalid>;
  readonly relink: (id: string, entry: SharedSetupEntry) => Effect.Effect<Account, AccountNotFound | AccountInvalid>;
  /** Runs the agent's `auth status` (exit code only); under a test switch only the stand-in runs. */
  readonly checkLogin: (id: string, identityOnly?: boolean) => Effect.Effect<Account, AccountNotFound | AccountInvalid>;
  /** Whether the last check found no CLI to ask: the account's status then says nothing, and nothing runs on it. */
  readonly cliMissing: (id: string) => boolean;
  /** No write and no `changes` frame when nothing changes (a turn may report `ok` each time). */
  readonly markStatus: (id: string, status: AccountStatus, credentialWarning?: boolean) => Effect.Effect<void>;
  /**
   * Takes who a usage check finds signed in (Codex: its status command names nobody). Asked for
   * before the check runs: a login or logout opened meanwhile makes the answer stale, and drops it.
   */
  readonly identityNote: (id: string) => (who: { readonly email: string | null; readonly plan: string | null }) => Effect.Effect<void>;
  /**
   * A Claude account's turns run (or no longer run) on a stored API key. While they do, a login
   * check never marks it as needing a sign-in: the CLI's own login is not what it runs on.
   */
  readonly markApiKey: (id: string, inUse: boolean) => Effect.Effect<void>;
  /** The live list on subscribe, then after every write. */
  readonly changes: Stream.Stream<ReadonlyArray<Account>>;
  /** Every account's config dir, removed accounts' included: the sandbox denies writes to all. */
  readonly configDirs: () => ReadonlyArray<string>;
  /**
   * The command of an account terminal's action, with the account it runs on; `null` when the
   * agent has no such action or no CLI may run (a test without the stand-in CLI).
   */
  readonly terminalCommand: (
    id: string,
    action: AccountTerminalAction,
  ) => Effect.Effect<{ readonly account: AccountContext; readonly command: AccountCommand | null }, AccountNotFound | AccountInvalid>;
  /**
   * Turn time (R9-1, for Task 5): whether the account's config dir equals, lies inside or
   * contains one of this turn's allow-write roots (its cwd roots and the owner's extra paths;
   * for a picked dir also the temp roots and caches). True means the turn must not run
   * (`sandbox-unavailable`). Every path is resolved afresh on each call (`realpath`, no cache
   * across calls), so a path swapped for a symlink is seen at the next turn. The default account (no config dir) never conflicts. T3's
   * policy denying writes to every config dir and the data dir is the backstop either way.
   */
  readonly accountDirConflicts: (
    id: string,
    roots: { readonly cwdRoots: ReadonlyArray<string>; readonly extraWritePaths: ReadonlyArray<string> },
  ) => boolean;
}

export class AccountService extends Context.Service<AccountService, AccountServiceShape>()(
  "aftermath/AccountService",
) {}

export type AccountServiceConfig = Pick<
  ServerConfig,
  "dataDir" | "profile" | "scriptedAgentDir" | "diagnostics" | "testClaudeApi" | "testAccountCli"
>;

const PATHS = {
  resolve,
  dirname,
  join,
  realpath: (p: string) => realpathSync.native(p),
  readlink: (p: string) => readlinkSync(p),
};

/** `canonicalDir` of `p`; `null` when even that throws (then nothing can be compared safely). */
const canonical = (p: string): string | null => {
  try {
    return canonicalDir(p, PATHS);
  } catch {
    return null;
  }
};

/** `a` equals `b` or lies inside it (both canonical). */
const within = (a: string, b: string): boolean =>
  a === b || a.startsWith(b.endsWith(sep) ? b : `${b}${sep}`);

/** Absolute, normalised, no trailing separator, not `/`, at most `SANDBOX_PATH_MAX`. */
const wellFormed = (p: string): boolean =>
  p.length > 0 &&
  p.length <= SANDBOX_PATH_MAX &&
  isAbsolute(p) &&
  normalize(p) === p &&
  p !== ROOT &&
  !p.endsWith(sep);

/** The owner's extra sandbox write paths as stored; `[]` when unset or unreadable. */
const parseExtraWritePaths = (raw: Option.Option<string>): ReadonlyArray<string> => {
  if (Option.isNone(raw)) return [];
  try {
    const parsed: unknown = JSON.parse(raw.value);
    const list =
      typeof parsed === "object" && parsed !== null ? (parsed as { extraWritePaths?: unknown }).extraWritePaths : undefined;
    return Array.isArray(list) ? list.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
};

const isUniqueViolation = (cause: unknown): { readonly constraint: string } | null => {
  const err = cause as { _tag?: string; reason?: { _tag?: string; constraint?: string } };
  return err._tag === "SqlError" && err.reason?._tag === "UniqueViolation"
    ? { constraint: err.reason.constraint ?? "" }
    : null;
};

export const accountServiceLayer = (
  config: AccountServiceConfig,
): Layer.Layer<AccountService, never, SqlClient.SqlClient | AgentRegistry> =>
  Layer.effect(
    AccountService,
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      const registry = yield* AgentRegistry;
      const withDb = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
        effect.pipe(Effect.provideContext(db));

      const lock = Semaphore.makeUnsafe(1);
      const serial = <A, E>(effect: Effect.Effect<A, E>) => Semaphore.withPermit(lock, effect);
      const hub = yield* PubSub.sliding<ReadonlyArray<Account>>(1);
      yield* Effect.addFinalizer(() => PubSub.shutdown(hub));

      const rows = new Map<string, AccountRow>();
      for (const row of yield* withDb(Accounts.all())) rows.set(row.id, row);
      // Accounts of a kind this build does not know: never listed or usable, but their config
      // dirs stay sandbox-denied and cannot become another account's dir.
      const foreignDirs = yield* withDb(Accounts.foreignConfigDirs());
      const defaults = new Map<AccountKind, string>();
      for (const kind of ACCOUNT_KINDS) {
        const stored = yield* withDb(Settings.get(defaultAccountKey(kind)));
        if (Option.isSome(stored)) defaults.set(kind, stored.value);
      }
      const links = new Map<string, ReadonlyArray<AccountLink>>();
      /**
       * Each non-default account's last shared-MCP state (spec §11.9), as its latest turn
       * resolved it: memory only, never stored; counts and a reason tag, never a value.
       */
      const mcpShares = new Map<string, AccountMcpShare>();
      /** Each account's login as its last check read it (`auth status`): memory only, never stored. */
      const identities = new Map<string, AccountIdentity>();
      /** Bumped when an account's login or logout terminal opens: older reads are stale. */
      const identityEpochs = new Map<string, number>();
      /** Last epoch at which an identity check completed for an account (avoids re-spawning when identity is null). */
      const identityCheckedEpoch = new Map<string, number>();
      /** Accounts with a background identity-only check currently in flight. */
      const inFlightIdentity = new Set<string>();
      /** Unprobed (`unknown`) accounts this start's check found no login for (`Account.signedOut`). */
      const signedOut = new Set<string>();

      const isLive = (row: AccountRow | undefined): row is AccountRow => row !== undefined && row.removedAt === null;

      const defaultIdOf = (kind: AccountKind): string => {
        const id = defaults.get(kind);
        const row = id === undefined ? undefined : rows.get(id);
        return isLive(row) && row.kind === kind ? row.id : SEEDED_DEFAULT[kind];
      };

      const sharedEntriesOf = (kind: AccountKind): ReadonlyArray<SharedSetupEntry> => {
        const offered = new Set(registry.get(kind).accountRecipe.sharedEntries);
        return SHARED_SETUP_ENTRIES.filter((entry) => offered.has(entry));
      };

      /** Accounts whose turns run on a stored API key (`markApiKey`). */
      const keyed = new Set<string>();
      const toAccount = (row: AccountRow): Account => ({
        ...(keyed.has(row.id) ? { apiKey: true } : {}),
        id: row.id,
        kind: row.kind,
        name: row.name,
        configDir: row.configDir,
        managed: row.managed,
        shareSetup: row.shareSetup,
        status: row.status,
        ...(row.status === "unknown" && signedOut.has(row.id) ? { signedOut: true } : {}),
        statusAt: row.statusAt,
        credentialWarning: row.credentialWarning,
        links: links.get(row.id) ?? [],
        mcpShare: row.configDir === null ? null : (mcpShares.get(row.id) ?? null),
        // A login the last check saw, while the account still reads as logged in.
        identity: row.status === "ok" ? (identities.get(row.id) ?? null) : null,
        isDefault: defaultIdOf(row.kind) === row.id,
        createdAt: row.createdAt,
      });

      const liveList = (): ReadonlyArray<Account> => [...rows.values()]
          // One of the further agents shows once its CLI is here, or while an account of it is in use.
          .filter((row): row is NonNullable<typeof row> => isLive(row) && (agentOffered(row.kind) || row.status === "ok"))
          .map(toAccount);

      /** `lstat` only, through `linkStates`; accounts that share nothing have no links. */
      const refreshLinks = (only?: string) =>
        Effect.promise(async () => {
          const home = homedir();
          for (const row of rows.values()) {
            if (only !== undefined && row.id !== only) continue;
            if (!isLive(row) || !row.shareSetup || row.configDir === null) {
              links.delete(row.id);
              continue;
            }
            const states = await linkStates(row.configDir, agentHomeOf(row.kind, home), sharedEntriesOf(row.kind));
            links.set(
              row.id,
              states.map(({ entry, state }) => ({ entry: entry as SharedSetupEntry, state })),
            );
          }
        });

      /** After a write: that account's links (all when unset), then one frame. */
      const changed = (only?: string) =>
        refreshLinks(only).pipe(Effect.andThen(Effect.suspend(() => PubSub.publish(hub, liveList()))), Effect.asVoid);

      const rowOf = (id: string) =>
        Effect.suspend(() => {
          const row = rows.get(id);
          return row === undefined ? Effect.fail(new AccountNotFound({ accountId: id })) : Effect.succeed(row);
        });
      const liveRowOf = (id: string) =>
        Effect.flatMap(rowOf(id), (row) =>
          row.removedAt === null ? Effect.succeed(row) : Effect.fail(new AccountInvalid({ reason: "removed" })),
        );

      /** Trimmed, 1..`ACCOUNT_NAME_MAX`, unique (case-insensitive) among the kind's live accounts. */
      const validName = (kind: AccountKind, raw: string, self?: string) =>
        Effect.suspend(() => {
          const name = raw.trim();
          if (name.length === 0 || name.length > ACCOUNT_NAME_MAX) {
            return Effect.fail(new AccountInvalid({ reason: "name" }));
          }
          const folded = name.toLowerCase();
          for (const row of rows.values()) {
            if (isLive(row) && row.kind === kind && row.id !== self && row.name.toLowerCase() === folded) {
              return Effect.fail(new AccountInvalid({ reason: "name" }));
            }
          }
          return Effect.succeed(name);
        });

      /**
       * The sandbox allow-write roots the owner controls (R9-1), canonical: the projects (every
       * thread's and worktree's cwd lies under one) and the owner's extra paths.
       */
      const ownerRoots = Effect.gen(function* () {
        const projects = yield* withDb(Accounts.projectPaths());
        const extra = parseExtraWritePaths(yield* withDb(Settings.get(SANDBOX_SETTINGS_KEY)));
        return [...projects, ...extra].map(canonical).filter((p): p is string => p !== null);
      });
      /** The fixed allow-write roots every policy has: both temp roots and the caches, canonical. */
      const fixedRoots = (): ReadonlyArray<string> => {
        const home = homedir();
        return [...TEMP_WRITE_DIRS, ...CACHE_WRITE_DIRS.map((dir) => join(home, dir))]
          .map(canonical)
          .filter((p): p is string => p !== null);
      };
      /** `dir` equals, lies inside or contains one of `roots` (all canonical). */
      const overlapsAny = (dir: string, roots: ReadonlyArray<string>): boolean =>
        roots.some((root) => within(dir, root) || within(root, dir));

      /**
       * A config dir the owner picked: well formed, an existing directory, not overlapping
       * `~/.claude`, the data dir, another account's dir or any sandbox allow-write root (equal,
       * inside or containing: a config dir inside a root lets a sandboxed command plant a hook
       * that runs unsandboxed; one containing a root would be denied over that project's own
       * cwd), and not the home dir. `realpath`/`lstat` only.
       */
      const checkGivenDir = (p: string, self?: string) =>
        Effect.gen(function* () {
          const refuse = new AccountInvalid({ reason: "config-dir" });
          if (!wellFormed(p)) return yield* Effect.fail(refuse);
          const isDir = yield* Effect.promise(() =>
            realpath(p).then(
              (real) => lstat(real).then((stats) => stats.isDirectory()),
              () => false,
            ),
          );
          if (!isDir) return yield* Effect.fail(refuse);
          const dir = canonical(p);
          if (dir === null) return yield* Effect.fail(refuse);
          const home = homedir();
          const overlapping = [...ACCOUNT_KINDS.map((kind) => agentHomeOf(kind, home)), config.dataDir, ...foreignDirs];
          for (const row of rows.values()) {
            if (row.id !== self && row.configDir !== null) overlapping.push(row.configDir);
          }
          for (const other of overlapping) {
            const c = canonical(other);
            if (c === null || within(dir, c) || within(c, dir)) return yield* Effect.fail(refuse);
          }
          const homeDir = canonical(home);
          if (homeDir === null || dir === homeDir) return yield* Effect.fail(refuse);
          if (overlapsAny(dir, [...(yield* ownerRoots), ...fixedRoots()])) return yield* Effect.fail(refuse);
          return p;
        });

      /**
       * A managed dir (`<dataDir>/accounts/<id>/config`, not created yet) against the owner's
       * roots: a project or extra path covering the data dir would make it writable. The fixed
       * roots are not checked here: an E2E data dir always lies in a temp root, and the packaged
       * one never does; T3's policy denies writes to the data dir and every config dir anyway.
       */
      const checkManagedDir = (p: string) =>
        Effect.gen(function* () {
          const dir = canonical(p);
          if (dir === null || overlapsAny(dir, yield* ownerRoots)) {
            return yield* Effect.fail(new AccountInvalid({ reason: "config-dir" }));
          }
        });

      // Resolved afresh on every call: a path swapped for a symlink since the last turn must not
      // keep its old resolution. The memo lives for one call only (a path named twice).
      const accountDirConflicts: AccountServiceShape["accountDirConflicts"] = (id, roots) => {
        const row = rows.get(id);
        if (row === undefined || row.configDir === null) return false;
        const memo = new Map<string, string | null>();
        const cachedCanonical = (p: string): string | null => {
          if (memo.has(p)) return memo.get(p) ?? null;
          const value = canonical(p);
          memo.set(p, value);
          return value;
        };
        const dir = cachedCanonical(row.configDir);
        // Unresolvable: fail closed.
        if (dir === null) return true;
        const owner = [...roots.cwdRoots, ...roots.extraWritePaths].map(cachedCanonical);
        if (owner.some((root) => root === null)) return true;
        const checked = owner.filter((root): root is string => root !== null);
        // Picked dirs also never overlap the fixed roots (see `checkManagedDir` for managed ones).
        const fixed = row.managed ? [] : fixedRoots().map(cachedCanonical).filter((r): r is string => r !== null);
        return overlapsAny(dir, [...checked, ...fixed]);
      };

      const list: AccountServiceShape["list"] = () => Effect.sync(liveList);

      const get: AccountServiceShape["get"] = (id) => Effect.map(rowOf(id), toAccount);

      const contextFor: AccountServiceShape["contextFor"] = (id) =>
        Effect.map(liveRowOf(id), (row) => ({ id: row.id, kind: row.kind, configDir: row.configDir }));

      const defaultFor: AccountServiceShape["defaultFor"] = (kind) =>
        Effect.suspend(() => {
          const row = rows.get(defaultIdOf(kind));
          // The seeded row is created by the migration and never hard-deleted.
          return row === undefined ? Effect.die(new Error("seeded default account missing")) : Effect.succeed(toAccount(row));
        });

      const create: AccountServiceShape["create"] = (input) =>
        serial(
          Effect.gen(function* () {
            const name = yield* validName(input.kind, input.name);
            let live = 0;
            for (const row of rows.values()) if (isLive(row) && countsTowardAccountsMax(row)) live += 1;
            if (live >= ACCOUNTS_MAX) return yield* Effect.fail(new AccountInvalid({ reason: "limit" }));
            const id = `${ACCOUNT_ID_PREFIX}${randomUUID()}`;
            const managed = input.configDir === undefined;
            const configDir =
              input.configDir === undefined
                ? join(config.dataDir, ACCOUNTS_DIR, id, CONFIG_SUBDIR)
                : yield* checkGivenDir(input.configDir);
            if (managed) yield* checkManagedDir(configDir);
            const createdAt = new Date().toISOString();
            // Not wrapped in `withDb` here: it runs on the transaction's connection below.
            const insert = Accounts.insert({
              id,
              kind: input.kind,
              name,
              configDir,
              managed,
              shareSetup: input.shareSetup,
              createdAt,
            }).pipe(
              Effect.catch((cause) => {
                const unique = isUniqueViolation(cause);
                if (unique === null) return Effect.die(cause);
                return Effect.fail(
                  new AccountInvalid({ reason: unique.constraint.includes("config_dir") ? "config-dir" : "name" }),
                );
              }),
            );
            // A managed dir is made only after its row is in, inside the row's transaction: a
            // refused insert leaves no dir, and a failed mkdir rolls the row back.
            const makeDir = Effect.gen(function* () {
              if (!managed) return;
              const made = yield* Effect.promise(() =>
                mkdir(configDir, { recursive: true, mode: ACCOUNT_DIR_MODE }).then(
                  () => true,
                  () => false,
                ),
              );
              if (!made) {
                log("create refused (config-dir: mkdir failed)");
                return yield* Effect.fail(new AccountInvalid({ reason: "config-dir" }));
              }
            });
            yield* withDb(
              Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(Effect.andThen(insert, makeDir))),
            ).pipe(Effect.catchTag("SqlError", (cause) => Effect.die(cause)));
            rows.set(id, {
              id,
              kind: input.kind,
              name,
              configDir,
              managed,
              shareSetup: input.shareSetup,
              status: "unknown",
              statusAt: null,
              credentialWarning: false,
              createdAt,
              removedAt: null,
            });
            if (input.shareSetup) {
              const made = yield* Effect.promise(() => createLinks(configDir, agentHomeOf(input.kind), sharedEntriesOf(input.kind)));
              log(`created (${managed ? "managed" : "picked"} dir, ${made} link(s))`);
            } else {
              log(`created (${managed ? "managed" : "picked"} dir, not shared)`);
            }
            yield* changed(id);
            return toAccount(rows.get(id) ?? (yield* Effect.die(new Error("account vanished"))));
          }),
        );

      const rename: AccountServiceShape["rename"] = (id, raw) =>
        serial(
          Effect.gen(function* () {
            const row = yield* liveRowOf(id);
            const name = yield* validName(row.kind, raw, id);
            yield* withDb(Accounts.rename(id, name)).pipe(
              Effect.catch((cause) =>
                isUniqueViolation(cause) === null
                  ? Effect.die(cause)
                  : Effect.fail(new AccountInvalid({ reason: "name" })),
              ),
            );
            const next = { ...row, name };
            rows.set(id, next);
            yield* changed(id);
            return toAccount(next);
          }),
        );

      const setDefault: AccountServiceShape["setDefault"] = (kind, id) =>
        serial(
          Effect.gen(function* () {
            const row = yield* liveRowOf(id);
            if (row.kind !== kind) return yield* Effect.fail(new AccountInvalid({ reason: "kind" }));
            yield* withDb(Settings.set(defaultAccountKey(kind), id));
            defaults.set(kind, id);
            yield* changed();
          }),
        );

      const remove: AccountServiceShape["remove"] = (id) =>
        serial(
          Effect.gen(function* () {
            const row = yield* liveRowOf(id);
            if (row.id === SEEDED_DEFAULT[row.kind] || defaultIdOf(row.kind) === row.id) {
              return yield* Effect.fail(new AccountInvalid({ reason: "in-use" }));
            }
            const at = new Date().toISOString();
            yield* withDb(Accounts.markRemoved(id, at));
            rows.set(id, { ...row, removedAt: at });
            links.delete(id);
            mcpShares.delete(id);
            identities.delete(id);
            // The stored key went with the row (`markRemoved`); so does the plain Vertex file made from it.
            keyed.delete(id);
            yield* Effect.promise(() => rm(join(config.dataDir, vertexKeyFileOf(id)), { force: true }).catch(() => undefined));
            registry.get(row.kind).closeAccount?.(id);
            log("removed (dir kept)");
            yield* changed(id);
          }),
        );

      const relink: AccountServiceShape["relink"] = (id, entry) =>
        serial(
          Effect.gen(function* () {
            const row = yield* liveRowOf(id);
            if (row.configDir === null || !row.shareSetup || !sharedEntriesOf(row.kind).includes(entry)) {
              return yield* Effect.fail(new AccountInvalid({ reason: "config-dir" }));
            }
            // R9-1 again: a project or extra path added since may now cover a picked dir.
            if (!row.managed) yield* checkGivenDir(row.configDir, id);
            const dir = row.configDir;
            const made = yield* Effect.promise(() => relinkEntry(dir, agentHomeOf(row.kind), entry).catch(() => false));
            log(`relink (${made ? "linked" : "unchanged"})`);
            yield* changed(id);
            return toAccount(row);
          }),
        );

      const writeStatus = (id: string, status: AccountStatus, credentialWarning: boolean | undefined) =>
        serial(
          Effect.gen(function* () {
            const row = rows.get(id);
            if (row === undefined) return;
            const warning = credentialWarning ?? row.credentialWarning;
            if (row.status === status && row.credentialWarning === warning && row.statusAt !== null) return;
            const at = new Date().toISOString();
            yield* withDb(Accounts.setStatus(id, status, at, credentialWarning));
            rows.set(id, { ...row, status, statusAt: at, credentialWarning: warning });
            yield* PubSub.publish(hub, liveList());
          }),
        );

      const markStatus: AccountServiceShape["markStatus"] = (id, status, credentialWarning) =>
        writeStatus(id, status, credentialWarning).pipe(
          Effect.tap(() => {
            const row = rows.get(id);
            const epoch = identityEpochs.get(id) ?? 0;
            if (
              status !== "ok" ||
              !isLive(row) ||
              row.kind === "muse" ||
              isMoreAgent(row.kind) ||
              identities.has(id) ||
              inFlightIdentity.has(id) ||
              identityCheckedEpoch.get(id) === epoch
            ) {
              return Effect.void;
            }
            inFlightIdentity.add(id);
            return Effect.forkDetach(
              checkLogin(id, true).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    inFlightIdentity.delete(id);
                  }),
                ),
                Effect.ignore,
              ),
            );
          }),
        );

      const missingCli = new Set<string>();
      const runLoginCheck = (id: string, mode: "full" | "identity-only" | "promote-ok") =>
        Effect.gen(function* () {
          yield* Effect.promise(loginPathReady);
          const row = yield* liveRowOf(id);
          const account = { id: row.id, kind: row.kind, configDir: row.configDir };
          const command = authCommand(account, "status", registry.get(row.kind).accountRecipe, config);
          const noteSignedOut = Effect.suspend(() => {
            if (mode !== "promote-ok" || signedOut.has(id) || rows.get(id)?.status !== "unknown") return Effect.void;
            signedOut.add(id);
            return PubSub.publish(hub, liveList()).pipe(Effect.asVoid);
          });
          if (command === null) {
            yield* noteSignedOut;
            log("check skipped (no CLI may run)");
            return toAccount(row);
          }
          // Outside the write lock: the check may take up to its timeout.
          const epoch = identityEpochs.get(id) ?? 0;
          const status = yield* Effect.promise(() => runAuthStatus(command, row.kind));
          if (status.missing === true) missingCli.add(id);
          else missingCli.delete(id);
          const { ok } = status;
          // `auth status` reports no name: the login's own cached profile does (same email only).
          const known = identities.get(id) ?? null;
          const read =
            status.identity === null || status.identity.email === null || row.kind !== "claude"
              ? status.identity
              : {
                  ...status.identity,
                  name: yield* Effect.promise(() =>
                    loginName(row.configDir ?? homedir(), status.identity!.email!),
                  ),
                };
          // Codex's status names no one: keep who its usage check found (`identityNote`).
          const identity =
            row.kind === "codex" && read !== null && read.email === null && known !== null && known.email !== null
              ? { ...read, email: known.email, plan: known.plan }
              : read;
          // A background read or an inconclusive timeout/spawn error changes nothing: keep last real status.
          if ((mode !== "full" && !ok) || status.inconclusive === true) {
            // Answered (or no CLI): asked once per login, so a turn that reports `ok` does not start
            // another one each time. One that timed out is asked again after the next turn.
            const answered = status.inconclusive !== true || status.missing === true;
            if (answered && row.kind !== "claude" && (identityEpochs.get(id) ?? 0) === epoch) identityCheckedEpoch.set(id, epoch);
            if (answered) yield* noteSignedOut;
            return yield* get(id);
          }
          // A login or logout terminal opened meanwhile (or the account went): this read may be
          // of the old login, so it leaves both identity and status to the check that follows.
          const current = (identityEpochs.get(id) ?? 0) === epoch && isLive(rows.get(id));
          if (!current) return yield* get(id);
          identityCheckedEpoch.set(id, epoch);
          const identityChanged = JSON.stringify(known) !== JSON.stringify(identity);
          if (identity === null) identities.delete(id);
          else identities.set(id, identity);
          const before = rows.get(id);
          const nextStatus = ok || keyed.has(id) ? "ok" : "needs-login";
          if ((known !== null && identityChanged) || (mode === "full" && before !== undefined && before.status !== nextStatus)) {
            registry.get(row.kind).closeAccount?.(row.id);
          }
          if (mode === "full" || (mode === "promote-ok" && ok)) yield* writeStatus(id, nextStatus, undefined);
          // `writeStatus` publishes only a status change; a new identity alone needs its own frame.
          if (rows.get(id) === before && identityChanged) {
            yield* PubSub.publish(hub, liveList());
          }
          return yield* get(id);
        });

      const identityNote: AccountServiceShape["identityNote"] = (id) => {
        const epoch = identityEpochs.get(id) ?? 0;
        return ({ email, plan }) =>
          Effect.suspend(() => {
            if (email === null || !isLive(rows.get(id)) || (identityEpochs.get(id) ?? 0) !== epoch) return Effect.void;
            const known = identities.get(id);
            if (known?.email === email && known.plan === plan) return Effect.void;
            identities.set(id, { name: null, orgName: null, authMethod: known?.authMethod ?? null, email, plan });
            return PubSub.publish(hub, liveList()).pipe(Effect.asVoid);
          });
      };

      const markApiKey: AccountServiceShape["markApiKey"] = (id, inUse) =>
        Effect.gen(function* () {
          const row = rows.get(id);
          if (!isLive(row) || inUse === keyed.has(id)) return;
          if (inUse) keyed.add(id);
          else keyed.delete(id);
          // A warm session holds the credential it started with.
          registry.get(row.kind).closeAccount?.(id);
          yield* PubSub.publish(hub, liveList());
          if (inUse) yield* markStatus(id, "ok", false);
          else yield* Effect.forkDetach(checkLogin(id).pipe(Effect.ignore));
        });

      const checkLogin: AccountServiceShape["checkLogin"] = (id, identityOnly = false) =>
        runLoginCheck(id, identityOnly ? "identity-only" : "full");

      const changes: AccountServiceShape["changes"] = Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(hub);
          yield* refreshLinks();
          return Stream.make(liveList()).pipe(Stream.concat(Stream.fromSubscription(subscription)));
        }),
      );

      const configDirs: AccountServiceShape["configDirs"] = () =>
        [...[...rows.values()].flatMap((row) => (row.configDir === null ? [] : [row.configDir])), ...foreignDirs];

      const terminalCommand: AccountServiceShape["terminalCommand"] = (id, action) =>
        Effect.map(liveRowOf(id), (row) => {
          // A login or logout terminal may change who it is: close any warm sessions holding the
          // old token, drop cached identity, and bump the epoch so in-flight checks cannot overwrite.
          identityEpochs.set(row.id, (identityEpochs.get(row.id) ?? 0) + 1);
          if (action === "login" || action === "login-code" || action === "logout") {
            registry.get(row.kind).closeAccount?.(row.id);
          }
          if (identities.delete(row.id)) Effect.runFork(Effect.suspend(() => PubSub.publish(hub, liveList())));
          const account = { id: row.id, kind: row.kind, configDir: row.configDir };
          return { account, command: authCommand(account, action, registry.get(row.kind).accountRecipe, config) };
        });

      // A turn's shared-MCP state: a `WatchAccounts` frame only when it changed (a turn reports
      // on every attempt). Never for the default account, which never resolves it.
      registry.onMcpShare((accountId, share) => {
        const row = rows.get(accountId);
        if (!isLive(row) || row.configDir === null) return;
        const last = mcpShares.get(accountId);
        if (
          last !== undefined &&
          last.count === share.count &&
          last.dropped === share.dropped &&
          last.reason === share.reason
        ) {
          return;
        }
        mcpShares.set(accountId, share);
        Effect.runFork(Effect.suspend(() => PubSub.publish(hub, liveList())));
      });

      const stopOffered = onAgentsOffered(() => void Effect.runFork(Effect.suspend(() => PubSub.publish(hub, liveList()))));
      yield* Effect.addFinalizer(() => Effect.sync(stopOffered));
      yield* Effect.forkDetach(Effect.promise(() => detectInstalledAgents()).pipe(Effect.ignore));

      // Boot: the link states once, so the first reads are complete.
      yield* refreshLinks();
      log(`loaded ${liveList().length} account(s)`);
      // Who each logged-in account is (memory only, so gone after a restart), read once in the
      // background: the composer and the chat header name accounts by their login. For unprobed
      // accounts (`unknown`, e.g. seeded Antigravity/Codex defaults), promote to `ok` if the CLI
      // is already signed in on this Mac (skipped under test switches; never demotes to needs-login).
      const probeUnknown = !testSwitchesActive(config);
      for (const row of rows.values()) {
        if (!isLive(row)) continue;
        if (row.status === "ok") {
          yield* Effect.forkDetach(runLoginCheck(row.id, "identity-only").pipe(Effect.ignore));
        } else if (probeUnknown && row.status === "unknown") {
          yield* Effect.forkDetach(runLoginCheck(row.id, "promote-ok").pipe(Effect.ignore));
        }
      }

      return AccountService.of({
        list,
        get,
        contextFor,
        defaultFor,
        create,
        rename,
        setDefault,
        remove,
        relink,
        checkLogin,
        cliMissing: (id) => missingCli.has(id),
        markStatus,
        identityNote,
        markApiKey,
        changes,
        configDirs,
        terminalCommand,
        accountDirConflicts,
      });
    }),
  );

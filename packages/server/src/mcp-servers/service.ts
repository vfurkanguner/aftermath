import { randomUUID } from "node:crypto";
import { chmod, lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type ConfiguredMcpServer,
  connectionOf,
  DbError,
  type ManagedMcpServer,
  type ManagedMcpServerInput,
  type McpConnection,
  McpServerInvalid,
  type McpServersList,
  McpShareFailed,
  type McpShareProposal,
  mcpInputProblem,
  NotFound,
  shareEntry,
} from "@aftermath/contracts";
import { Context, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import * as McpServers from "../db/mcp-servers.js";
import type { McpServerRow, StoredPair } from "../db/mcp-servers.js";
import * as Projects from "../db/projects.js";
import { configuredServers } from "../mcp-apps/config-servers.js";
import type { McpSecretStore, SecretKind } from "./secrets.js";

/*
 * MCP servers, per project (Settings › MCP servers). The configured servers (the CLI's own
 * configs) are listed read-only; the managed ones are added, edited, switched and removed here,
 * their secret values kept by `McpSecretStore` (the Keychain) and never answered. Enabled managed
 * servers are what an owner chat's turn gets (`turnServers`) and what an MCP App view of theirs
 * dials (`connection`). "Share with repo" writes one entry to the project's `.mcp.json`, exactly
 * as the preview showed it. Nothing here logs a value.
 */

const DB_MESSAGE = "A database error occurred.";
const SHARE_FILE = ".mcp.json";
const MAX_SHARE_BYTES = 1024 * 1024;
/** Statuses kept per project (the newest win). */
const STATUS_MAX = 128;

type Errors = NotFound | DbError;

export interface McpServersShape {
  readonly list: (projectId: string) => Effect.Effect<McpServersList, Errors>;
  readonly save: (projectId: string, id: string | undefined, input: ManagedMcpServerInput) => Effect.Effect<ManagedMcpServer, McpServerInvalid | Errors>;
  readonly setEnabled: (projectId: string, id: string, enabled: boolean) => Effect.Effect<void, Errors>;
  readonly remove: (projectId: string, id: string) => Effect.Effect<void, Errors>;
  readonly previewShare: (projectId: string, id: string) => Effect.Effect<McpShareProposal, McpShareFailed | Errors>;
  readonly share: (projectId: string, id: string, content: string) => Effect.Effect<void, McpShareFailed | Errors>;
  /** The project's enabled managed servers as a turn's `projectMcpServers`; empty on any failure. */
  readonly turnServers: (projectId: string) => Effect.Effect<Readonly<Record<string, McpConnection>>>;
  /** An enabled managed server's connection by name; null when none. */
  readonly connection: (projectId: string, name: string) => Effect.Effect<McpConnection | null>;
  /**
   * The CLI's statuses from a chat's turn in the project. Only an owner chat's turn runs the managed
   * servers (and lets an enabled one override the configured server of that name), so only its
   * statuses are kept: a card's or a grantee's turn may run the repo's server of the same name.
   */
  readonly noteStatus: (
    projectId: string,
    servers: ReadonlyArray<{ readonly name: string; readonly status: string }>,
    turn: { readonly ownerChat: boolean },
  ) => void;
}

export class McpServersService extends Context.Service<McpServersService, McpServersShape>()("aftermath/McpServers") {}

export interface McpServersOptions {
  readonly secrets: McpSecretStore;
  /** Test seam: the home whose `~/.claude.json` is read. */
  readonly home?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The connection a turn or a view uses: secrets filled in from the store, a missing one left out. */
export const connectionFor = (row: McpServerRow, secrets: McpSecretStore): McpConnection => {
  const values = (kind: SecretKind, pairs: ReadonlyArray<StoredPair>): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const p of pairs) {
      const value = p.secret ? secrets.get(row.id, kind, p.key) : p.value;
      if (value !== undefined) out[p.key] = value;
    }
    return out;
  };
  return row.transport === "stdio"
    ? { type: "stdio", command: row.command, args: [...row.args], env: values("env", row.env) }
    : { type: row.transport, url: row.url, headers: values("header", row.headers) };
};

export const mcpServersLayer = (opts: McpServersOptions) =>
  Layer.effect(
    McpServersService,
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      const withDb = Effect.provideContext(db);
      const secrets = opts.secrets;
      const home = opts.home ?? homedir();
      /** projectId → server name → the CLI's last status. */
      const statuses = new Map<string, Map<string, string>>();

      // Values whose server is gone (removed with its project) are dropped from the Keychain too.
      const ids = yield* McpServers.allIds.pipe(withDb, Effect.orElseSucceed(() => null));
      if (ids !== null) secrets.keepOnly(new Set(ids));

      const boundary = <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(Effect.catchDefect(() => Effect.fail(new DbError({ message: DB_MESSAGE }))));

      const projectPath = (projectId: string) =>
        Effect.gen(function* () {
          const project = yield* Projects.get(projectId).pipe(withDb);
          if (Option.isNone(project)) return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
          return project.value.path;
        });

      const rowOf = (projectId: string, id: string) =>
        Effect.gen(function* () {
          const row = yield* McpServers.get(projectId, id).pipe(withDb, Effect.orDie);
          if (Option.isNone(row)) return yield* Effect.fail(new NotFound({ what: "mcp server", id }));
          return row.value;
        });

      /** The repo's `.mcp.json`: `null` when absent; a failure when unreadable, too big, not a JSON object, or a link. */
      const readShareFile = (path: string) =>
        Effect.tryPromise({
          try: async (): Promise<Record<string, unknown> | null> => {
            const file = join(path, SHARE_FILE);
            const info = await lstat(file).catch((e: NodeJS.ErrnoException) => {
              if (e.code === "ENOENT") return null;
              throw new Error("unreadable");
            });
            if (info === null) return null;
            if (!info.isFile()) throw new Error("not a file");
            if (info.size > MAX_SHARE_BYTES) throw new Error("too big");
            const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
            if (!isRecord(parsed)) throw new Error("not an object");
            if (parsed["mcpServers"] !== undefined && !isRecord(parsed["mcpServers"])) throw new Error("no servers object");
            return parsed;
          },
          catch: () =>
            new McpShareFailed({ message: "The project's .mcp.json is not a plain JSON file Aftermath can edit. Fix it by hand first." }),
        });

      const toManaged = (row: McpServerRow, inRepo: ReadonlySet<string>, views: ReadonlyMap<string, string[]>): ManagedMcpServer => {
        const pairs = (kind: SecretKind, list: ReadonlyArray<StoredPair>) =>
          list.map((p) =>
            p.secret
              ? { key: p.key, secret: true, set: secrets.has(row.id, kind, p.key) }
              : { key: p.key, secret: false, value: p.value ?? "", set: true },
          );
        const status = statuses.get(row.projectId)?.get(row.name);
        return {
          id: row.id,
          name: row.name,
          transport: row.transport,
          command: row.command,
          args: row.args,
          url: row.url,
          env: pairs("env", row.env),
          headers: pairs("header", row.headers),
          enabled: row.enabled,
          inRepo: inRepo.has(row.name),
          ...(status === undefined ? {} : { status }),
          viewTools: views.get(row.name) ?? [],
        };
      };

      const repoNames = (path: string) =>
        readShareFile(path).pipe(
          Effect.map((file) => new Set(isRecord(file?.["mcpServers"]) ? Object.keys(file["mcpServers"]) : [])),
          Effect.orElseSucceed(() => new Set<string>()),
        );

      const list: McpServersShape["list"] = (projectId) =>
        boundary(
          Effect.gen(function* () {
            const path = yield* projectPath(projectId);
            const rows = yield* McpServers.list(projectId).pipe(withDb, Effect.orDie);
            const views = yield* McpServers.viewTools(projectId).pipe(withDb, Effect.orDie);
            const inRepo = yield* repoNames(path);
            const found = yield* Effect.promise(() => configuredServers(path, home).catch(() => []));
            const enabled = new Set(rows.filter((r) => r.enabled).map((r) => r.name));
            const seen = statuses.get(projectId);
            const configured = found.map((s): ConfiguredMcpServer => {
              const dialable = connectionOf(s.config);
              const declared = s.config["type"];
              const status = seen?.get(s.name);
              return {
                name: s.name,
                source: s.source,
                transport: dialable?.type ?? (declared === undefined ? "stdio" : "other"),
                overridden: enabled.has(s.name),
                ...(status === undefined ? {} : { status }),
                viewTools: views.get(s.name) ?? [],
              };
            });
            return { configured, managed: rows.map((r) => toManaged(r, inRepo, views)), secretsKept: secrets.kept };
          }),
        );

      const save: McpServersShape["save"] = (projectId, id, input) =>
        boundary(
          Effect.gen(function* () {
            const path = yield* projectPath(projectId);
            const problem = mcpInputProblem(input);
            if (problem !== null) return yield* Effect.fail(new McpServerInvalid({ message: problem }));
            const existing = id === undefined ? undefined : yield* rowOf(projectId, id);
            const clash = yield* McpServers.byName(projectId, input.name).pipe(withDb, Effect.orDie);
            if (Option.isSome(clash) && clash.value.id !== existing?.id) {
              return yield* Effect.fail(new McpServerInvalid({ message: `There is already a server named ${input.name}.` }));
            }
            const serverId = existing?.id ?? randomUUID();
            const stdio = input.transport === "stdio";
            const set: Array<readonly [SecretKind, string, string]> = [];
            const keptSecrets = new Set<string>();
            const stored = (kind: SecretKind, pairs: ManagedMcpServerInput["env"]) =>
              pairs.map((p): StoredPair => {
                if (!p.secret) return { key: p.key, secret: false, value: p.value ?? "" };
                keptSecrets.add(`${kind}/${p.key}`);
                if (p.value !== undefined) set.push([kind, p.key, p.value]);
                return { key: p.key, secret: true };
              });
            const env = stored("env", stdio ? input.env : []);
            const headers = stored("header", stdio ? [] : input.headers);
            // A secret sent without a value keeps the stored one; a new one needs a value.
            for (const [kind, pairs] of [
              ["env", stdio ? input.env : []],
              ["header", stdio ? [] : input.headers],
            ] as const) {
              const missing = pairs.find((p) => p.secret && p.value === undefined && !secrets.has(serverId, kind, p.key));
              if (missing !== undefined) return yield* Effect.fail(new McpServerInvalid({ message: `${missing.key} needs a value.` }));
            }
            const drop: Array<readonly [SecretKind, string]> = [];
            for (const [kind, pairs] of [
              ["env", existing?.env ?? []],
              ["header", existing?.headers ?? []],
            ] as const) {
              for (const p of pairs) if (p.secret && !keptSecrets.has(`${kind}/${p.key}`)) drop.push([kind, p.key]);
            }
            const row: McpServerRow = {
              id: serverId,
              projectId,
              name: input.name,
              transport: input.transport,
              command: stdio ? input.command.trim() : "",
              args: stdio ? input.args : [],
              url: stdio ? "" : input.url.trim(),
              env,
              headers,
              enabled: existing?.enabled ?? true,
            };
            yield* McpServers.upsert(row).pipe(withDb, Effect.orDie);
            secrets.update(serverId, set, drop);
            const views = yield* McpServers.viewTools(projectId).pipe(withDb, Effect.orDie);
            return toManaged(row, yield* repoNames(path), views);
          }),
        );

      const setEnabled: McpServersShape["setEnabled"] = (projectId, id, enabled) =>
        boundary(
          Effect.gen(function* () {
            yield* rowOf(projectId, id);
            yield* McpServers.setEnabled(projectId, id, enabled).pipe(withDb, Effect.orDie);
          }),
        );

      const remove: McpServersShape["remove"] = (projectId, id) =>
        boundary(
          Effect.gen(function* () {
            yield* rowOf(projectId, id);
            yield* McpServers.remove(projectId, id).pipe(withDb, Effect.orDie);
            secrets.forget(id);
          }),
        );

      const proposal = (projectId: string, id: string) =>
        Effect.gen(function* () {
          const path = yield* projectPath(projectId);
          const row = yield* rowOf(projectId, id);
          const file = (yield* readShareFile(path)) ?? {};
          const servers = isRecord(file["mcpServers"]) ? file["mcpServers"] : {};
          const { entry, placeholders } = shareEntry({
            transport: row.transport,
            command: row.command,
            args: row.args,
            url: row.url,
            // Only keys and plain values: a secret becomes its `${NAME}`, never its value.
            env: row.env.map((p) => ({ key: p.key, secret: p.secret, set: true, ...(p.secret ? {} : { value: p.value ?? "" }) })),
            headers: row.headers.map((p) => ({ key: p.key, secret: p.secret, set: true, ...(p.secret ? {} : { value: p.value ?? "" }) })),
          });
          const next = { ...file, mcpServers: { ...servers, [row.name]: entry } };
          return {
            path,
            proposal: {
              path: SHARE_FILE,
              content: `${JSON.stringify(next, null, 2)}\n`,
              placeholders,
              replaces: Object.hasOwn(servers, row.name),
            } satisfies McpShareProposal,
          };
        });

      const previewShare: McpServersShape["previewShare"] = (projectId, id) =>
        boundary(Effect.map(proposal(projectId, id), (p) => p.proposal));

      const share: McpServersShape["share"] = (projectId, id, content) =>
        boundary(
          Effect.gen(function* () {
            const { path, proposal: now } = yield* proposal(projectId, id);
            // Only what the owner saw is written: a file changed since the preview is refused.
            if (now.content !== content) {
              return yield* Effect.fail(new McpShareFailed({ message: "The project's .mcp.json changed since the preview. Review it again." }));
            }
            yield* Effect.tryPromise({
              try: async () => {
                const file = join(path, SHARE_FILE);
                const tmp = `${file}.aftermath-${randomUUID()}.tmp`;
                // An existing file keeps its permissions (a 0600 .mcp.json stays 0600); a new one is 0644.
                const mode = await lstat(file).then(
                  (st) => st.mode & 0o777,
                  () => 0o644,
                );
                try {
                  await writeFile(tmp, content, { encoding: "utf8", flag: "wx", mode });
                  await chmod(tmp, mode); // past the umask
                  await rename(tmp, file);
                } catch (e) {
                  await rm(tmp, { force: true });
                  throw e;
                }
              },
              catch: () => new McpShareFailed({ message: "Could not write .mcp.json." }),
            });
          }),
        );

      const turnServers: McpServersShape["turnServers"] = (projectId) =>
        McpServers.list(projectId).pipe(
          withDb,
          Effect.map((rows) => {
            const out: Record<string, McpConnection> = Object.create(null) as Record<string, McpConnection>;
            for (const row of rows) if (row.enabled) out[row.name] = connectionFor(row, secrets);
            return out;
          }),
          Effect.catchCause(() =>
            Effect.sync(() => {
              console.error("[server] mcp servers: managed servers skipped (database)");
              return {};
            }),
          ),
        );

      const connection: McpServersShape["connection"] = (projectId, name) =>
        McpServers.byName(projectId, name).pipe(
          withDb,
          Effect.map((row) => (Option.isSome(row) && row.value.enabled ? connectionFor(row.value, secrets) : null)),
          Effect.catchCause(() => Effect.succeed(null)),
        );

      const noteStatus: McpServersShape["noteStatus"] = (projectId, servers, turn) => {
        if (!turn.ownerChat) return;
        const seen = statuses.get(projectId) ?? new Map<string, string>();
        for (const s of servers) {
          seen.delete(s.name);
          seen.set(s.name, s.status.slice(0, 40));
        }
        while (seen.size > STATUS_MAX) {
          const oldest = seen.keys().next();
          if (oldest.done === true) break;
          seen.delete(oldest.value);
        }
        statuses.set(projectId, seen);
      };

      return McpServersService.of({ list, save, setEnabled, remove, previewShare, share, turnServers, connection, noteStatus });
    }),
  );

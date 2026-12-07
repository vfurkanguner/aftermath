import type { McpSecrets, SERVER_TO_SHELL } from "@aftermath/contracts";

/*
 * MCP servers (Settings, per project): the managed servers' secret values. The desktop main keeps
 * them in the Keychain and hands them over at start (`SERVER_CONFIG.mcpSecrets`); every change is
 * sent back whole (`mcp-secrets`), so the main's copy is always this one. In memory only here:
 * never in the database, a file, a log line or an RPC answer. Without the desktop (the standalone
 * server) they last until it stops (`kept: false`).
 */

export type SecretKind = "env" | "header";

export interface McpSecretStore {
  /** Whether a change outlives this process (the Keychain is reachable). */
  readonly kept: boolean;
  readonly get: (serverId: string, kind: SecretKind, key: string) => string | undefined;
  readonly has: (serverId: string, kind: SecretKind, key: string) => boolean;
  /**
   * Applies one server's changes at once: `set` values written, `drop` keys removed; sent to the
   * main once. A no-op change sends nothing.
   */
  readonly update: (serverId: string, set: ReadonlyArray<readonly [SecretKind, string, string]>, drop: ReadonlyArray<readonly [SecretKind, string]>) => void;
  /** Removes every value of `serverId`. */
  readonly forget: (serverId: string) => void;
  /** Removes the values of every server not in `ids` (rows gone with their project). */
  readonly keepOnly: (ids: ReadonlySet<string>) => void;
}

const SEP = "/";
const keyOf = (serverId: string, kind: SecretKind, key: string) => `${serverId}${SEP}${kind}${SEP}${key}`;
const serverOf = (k: string) => k.slice(0, k.indexOf(SEP));

export const makeMcpSecretStore = (
  initial: McpSecrets | undefined,
  post: ((message: SERVER_TO_SHELL) => void) | null,
): McpSecretStore => {
  const values = new Map<string, string>(Object.entries(initial ?? {}));
  const persist = () => post?.({ type: "mcp-secrets", values: Object.fromEntries(values) });
  return {
    kept: post !== null,
    get: (serverId, kind, key) => values.get(keyOf(serverId, kind, key)),
    has: (serverId, kind, key) => values.has(keyOf(serverId, kind, key)),
    update: (serverId, set, drop) => {
      let changed = false;
      for (const [kind, key] of drop) changed = values.delete(keyOf(serverId, kind, key)) || changed;
      for (const [kind, key, value] of set) {
        const k = keyOf(serverId, kind, key);
        if (values.get(k) === value) continue;
        values.set(k, value);
        changed = true;
      }
      if (changed) persist();
    },
    forget: (serverId) => {
      let changed = false;
      for (const k of [...values.keys()]) if (serverOf(k) === serverId) changed = values.delete(k) || changed;
      if (changed) persist();
    },
    keepOnly: (ids) => {
      let changed = false;
      for (const k of [...values.keys()]) if (!ids.has(serverOf(k))) changed = values.delete(k) || changed;
      if (changed) persist();
    },
  };
};

import { tmpdir } from "node:os";
import {
  type CodexHistoryClient,
  type CodexHistoryTurn,
  type CodexThreadSummary,
  codexEnv,
  openCodexHistory,
  spawnCodexAppServer,
} from "@aftermath/agent-codex";
import type { AccountContext, EventBody } from "@aftermath/contracts";
import type { ImportedTurn } from "../db/threads.js";
import { maskSecrets } from "../kanban/diff-gates.js";

/*
 * Codex sessions (agent session search, card 2026-12-14): read through Codex's own app-server
 * (`thread/list`, `thread/read`), never from its files. One app-server per Codex account at a
 * time, reused by consecutive reads (a refresh reads many threads) and closed once idle.
 */

/** An idle history app-server is closed after this. */
export const CODEX_CLIENT_IDLE_MS = 15_000;
/** A listing is reused this long (a refresh lists once for every project). */
export const CODEX_LIST_CACHE_MS = 30_000;

/** The seam: the real one is `appServerCodexReader`; tests hand in their own. */
export interface CodexHistoryReader {
  readonly list: (account: AccountContext) => Promise<ReadonlyArray<CodexThreadSummary>>;
  readonly read: (account: AccountContext, threadId: string) => Promise<ReadonlyArray<CodexHistoryTurn>>;
}

/** Reads through `codex app-server` with the account's env (its `CODEX_HOME`), as the adapter spawns it. */
export const appServerCodexReader = (opts: { readonly baseEnv?: Readonly<Record<string, string | undefined>> } = {}): CodexHistoryReader => {
  const clients = new Map<string, { client: Promise<CodexHistoryClient>; idle: ReturnType<typeof setTimeout> | undefined }>();
  const listed = new Map<string, { readonly at: number; readonly value: ReadonlyArray<CodexThreadSummary> }>();

  const drop = (accountId: string) => {
    const entry = clients.get(accountId);
    clients.delete(accountId);
    if (entry === undefined) return;
    if (entry.idle !== undefined) clearTimeout(entry.idle);
    void entry.client.then((c) => c.close(), () => undefined);
  };

  const withClient = async <A>(account: AccountContext, use: (c: CodexHistoryClient) => Promise<A>): Promise<A> => {
    let entry = clients.get(account.id);
    if (entry !== undefined) {
      const open = await entry.client.catch(() => null);
      if (open === null || open.closed()) {
        drop(account.id);
        entry = undefined;
      }
    }
    if (entry === undefined) {
      const env = codexEnv({ account, agentEnv: {} }, opts.baseEnv ?? process.env);
      const client = openCodexHistory(spawnCodexAppServer({ cwd: tmpdir(), env }));
      entry = { client, idle: undefined };
      clients.set(account.id, entry);
    }
    if (entry.idle !== undefined) clearTimeout(entry.idle);
    const mine = entry;
    try {
      return await use(await mine.client);
    } catch (error) {
      drop(account.id);
      throw error;
    } finally {
      if (clients.get(account.id) === mine) {
        mine.idle = setTimeout(() => drop(account.id), CODEX_CLIENT_IDLE_MS);
        mine.idle.unref?.();
      }
    }
  };

  return {
    list: async (account) => {
      const hit = listed.get(account.id);
      if (hit !== undefined && Date.now() - hit.at < CODEX_LIST_CACHE_MS) return hit.value;
      const value = await withClient(account, (c) => c.list());
      listed.set(account.id, { at: Date.now(), value });
      return value;
    },
    read: (account, threadId) => withClient(account, (c) => c.read(threadId)),
  };
};

export interface MappedCodexHistory {
  readonly turns: ReadonlyArray<ImportedTurn>;
  readonly masked: number;
}

/**
 * Codex turns as the chat's own events (masked): `user-message`, `turn-started` (agent codex),
 * one `text-delta` part per agent message, `turn-completed`.
 */
export const mapCodexHistory = (history: ReadonlyArray<CodexHistoryTurn>, opts: { readonly model: string; readonly fallbackAt: string }): MappedCodexHistory => {
  let masked = 0;
  const mask = (text: string): string => {
    const r = maskSecrets(text);
    masked += r.count;
    return r.text;
  };
  const turns = history.map((t, i): ImportedTurn => {
    const bodies: Array<EventBody> = [];
    if (t.user !== "") bodies.push({ type: "user-message", text: mask(t.user) });
    bodies.push({ type: "turn-started", agent: "codex", model: opts.model, permissionMode: "auto" });
    t.assistant.forEach((text, part) => bodies.push({ type: "text-delta", partId: `${t.id || i}:${part}`, text: mask(text) }));
    bodies.push({ type: "turn-completed" });
    return { turnId: `imported-codex-${t.id || i}`, at: t.at ?? opts.fallbackAt, bodies };
  });
  return { turns, masked };
};

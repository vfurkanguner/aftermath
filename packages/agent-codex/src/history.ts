/*
 * Codex's own session history, read through `codex app-server` (agent session search, card
 * 2026-12-14): `thread/list` pages the account's threads, `thread/read` with `includeTurns`
 * returns one thread's turns. Aftermath never opens Codex's session files; the app-server reads
 * them under the account's `CODEX_HOME`. Only the text the user typed and the agent's messages
 * are kept: commands, file changes, tool calls and reasoning are left out.
 */
import { CLIENT_NAME, CLIENT_TITLE } from "./protocol.js";
import { RpcClient, type Transport } from "./rpc.js";

/** One page of `thread/list`. */
export const CODEX_THREAD_PAGE = 100;
/** Most pages read per listing (`CODEX_THREAD_PAGE` × this threads). */
export const CODEX_THREAD_PAGES_MAX = 50;
/** A history request that does not answer within this fails (and its child is closed). */
export const CODEX_HISTORY_TIMEOUT_MS = 30_000;

export interface CodexThreadSummary {
  readonly id: string;
  /** The folder the thread ran in (absolute). */
  readonly cwd: string;
  /** Its user-facing title, else its first message ("preview"). */
  readonly title: string;
  /** Epoch ms of its last update. */
  readonly updatedAtMs: number;
}

export interface CodexHistoryTurn {
  readonly id: string;
  /** ISO time the turn started, when Codex recorded it. */
  readonly at: string | null;
  /** What the user typed (text inputs joined). */
  readonly user: string;
  /** The agent's messages, in order. */
  readonly assistant: ReadonlyArray<string>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const secondsToMs = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1000) : null);

/** A subagent's thread (spawned by another thread) is that thread's own work, never listed. */
const isSubAgent = (t: Record<string, unknown>): boolean =>
  (typeof t["parentThreadId"] === "string" && t["parentThreadId"] !== "") || (isRecord(t["source"]) && "subAgent" in t["source"]);

/** A `Thread` of `thread/list` as a summary; null for a subagent, an ephemeral or a malformed one. */
export const codexThreadSummary = (raw: unknown): CodexThreadSummary | null => {
  if (!isRecord(raw)) return null;
  const id = str(raw["id"]);
  const cwd = str(raw["cwd"]);
  if (id === "" || cwd === "" || raw["ephemeral"] === true || isSubAgent(raw)) return null;
  const name = str(raw["name"]).trim();
  const updated = secondsToMs(raw["updatedAt"]) ?? secondsToMs(raw["createdAt"]) ?? 0;
  return { id, cwd, title: (name || str(raw["preview"])).replace(/\s+/g, " ").trim(), updatedAtMs: Math.max(0, updated) };
};

/** A `Thread` of `thread/read` (with its turns) as text turns: user text and agent messages only. */
export const codexHistoryTurns = (thread: unknown): ReadonlyArray<CodexHistoryTurn> => {
  if (!isRecord(thread) || !Array.isArray(thread["turns"])) return [];
  const turns: Array<CodexHistoryTurn> = [];
  for (const raw of thread["turns"]) {
    if (!isRecord(raw) || !Array.isArray(raw["items"])) continue;
    const user: Array<string> = [];
    const assistant: Array<string> = [];
    for (const item of raw["items"]) {
      if (!isRecord(item)) continue;
      if (item["type"] === "userMessage" && Array.isArray(item["content"])) {
        for (const input of item["content"]) if (isRecord(input) && input["type"] === "text" && str(input["text"]) !== "") user.push(str(input["text"]));
      } else if (item["type"] === "agentMessage" && str(item["text"]).trim() !== "") {
        assistant.push(str(item["text"]));
      }
    }
    if (user.length === 0 && assistant.length === 0) continue;
    const started = secondsToMs(raw["startedAt"]);
    turns.push({ id: str(raw["id"]), at: started === null ? null : new Date(started).toISOString(), user: user.join("\n"), assistant });
  }
  return turns;
};

/** The app-server child a history client talks to (the adapter's `CodexChild`). */
export interface CodexHistoryChild {
  readonly transport: Transport;
}

export interface CodexHistoryClient {
  /** Every listed (non-subagent) thread of the account, newest first as Codex orders them. */
  readonly list: () => Promise<ReadonlyArray<CodexThreadSummary>>;
  /** One thread's text turns, oldest first. */
  readonly read: (threadId: string) => Promise<ReadonlyArray<CodexHistoryTurn>>;
  readonly close: () => void;
  readonly closed: () => boolean;
}

const bounded = <T>(request: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Codex did not answer")), ms);
    request.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });

/** Opens one app-server (`child`) for reading history: initialized, then `list` and `read` on it. */
export const openCodexHistory = async (
  child: CodexHistoryChild,
  opts: { readonly version?: string; readonly timeoutMs?: number } = {},
): Promise<CodexHistoryClient> => {
  const timeoutMs = opts.timeoutMs ?? CODEX_HISTORY_TIMEOUT_MS;
  const client = new RpcClient(child.transport);
  try {
    await bounded(
      client.request("initialize", { clientInfo: { name: CLIENT_NAME, title: CLIENT_TITLE, version: opts.version ?? "0.0.0" } }),
      timeoutMs,
    );
  } catch (error) {
    client.close();
    throw error;
  }
  client.notify("initialized");
  return {
    list: async () => {
      const out: Array<CodexThreadSummary> = [];
      let cursor: string | null = null;
      for (let page = 0; page < CODEX_THREAD_PAGES_MAX; page += 1) {
        const params: Record<string, string | number> = cursor === null ? { limit: CODEX_THREAD_PAGE } : { cursor, limit: CODEX_THREAD_PAGE };
        const res: unknown = await bounded(client.request<unknown>("thread/list", params), timeoutMs);
        const data = isRecord(res) && Array.isArray(res["data"]) ? res["data"] : [];
        for (const raw of data) {
          const summary = codexThreadSummary(raw);
          if (summary !== null) out.push(summary);
        }
        const next = isRecord(res) ? res["nextCursor"] : null;
        if (typeof next !== "string" || next === "" || data.length === 0) break;
        cursor = next;
      }
      return out;
    },
    read: async (threadId) => {
      const res: unknown = await bounded(client.request<unknown>("thread/read", { threadId, includeTurns: true }), timeoutMs);
      return codexHistoryTurns(isRecord(res) ? res["thread"] : null);
    },
    close: () => client.close(),
    closed: () => client.closed,
  };
};

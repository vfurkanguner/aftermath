import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import WebSocket from "ws";

const TERMINAL_TYPES = ["turn-completed", "turn-failed", "turn-interrupted"];
const RPC_TIMEOUT_MS = 5_000;

export type ThreadFacts = {
  agentSessionId: string | null;
  turns: number;
  /** Terminal events per turn, in turn order: each must be exactly 1. */
  terminalsPerTurn: number[];
  /** Event count by type, as persisted. */
  eventTypes: Record<string, number>;
  /** Resolutions of approval requests, as persisted. */
  approvalResolutions: string[];
};

/** What the server persisted for one thread, read straight from the app's SQLite file. */
export function threadFacts(dataDir: string, threadId: string): ThreadFacts {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    const thread = db.prepare("SELECT agent_session_id AS s FROM threads WHERE id = ?").get(threadId) as
      | { s: string | null }
      | undefined;
    const rows = db
      .prepare("SELECT turn_id AS turnId, type, body FROM messages WHERE thread_id = ? ORDER BY seq")
      .all(threadId) as { turnId: string; type: string; body: string }[];
    const turnOrder: string[] = [];
    const terminals = new Map<string, number>();
    const eventTypes: Record<string, number> = {};
    const approvalResolutions: string[] = [];
    for (const r of rows) {
      if (!terminals.has(r.turnId)) {
        turnOrder.push(r.turnId);
        terminals.set(r.turnId, 0);
      }
      eventTypes[r.type] = (eventTypes[r.type] ?? 0) + 1;
      if (TERMINAL_TYPES.includes(r.type)) terminals.set(r.turnId, terminals.get(r.turnId)! + 1);
      if (r.type === "approval-resolved") {
        const body = JSON.parse(r.body) as Record<string, unknown>;
        approvalResolutions.push(String(body.decision ?? body.resolution ?? "unknown"));
      }
    }
    return {
      agentSessionId: thread?.s ?? null,
      turns: turnOrder.length,
      terminalsPerTurn: turnOrder.map((t) => terminals.get(t)!),
      eventTypes,
      approvalResolutions,
    };
  } finally {
    db.close();
  }
}

export type RpcExit = { ok: true; value: unknown } | { ok: false; tag: string };

/**
 * One raw Effect RPC call over the app's own socket, bypassing the renderer, so a
 * server-side rule is proven by the server. The token stays in this process only.
 */
export async function rawRpc(page: Page, tag: string, payload: unknown): Promise<RpcExit> {
  const { serverUrl, token } = await page.evaluate(() => {
    const a = (window as unknown as { aftermath: { serverUrl: string; token: string } }).aftermath;
    return { serverUrl: a.serverUrl, token: a.token };
  });
  const url = new URL("/rpc", serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("token", token);
  return new Promise<RpcExit>((resolve, reject) => {
    const ws = new WebSocket(url.toString());
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`rpc ${tag}: no Exit within ${RPC_TIMEOUT_MS} ms`));
    }, RPC_TIMEOUT_MS);
    ws.on("open", () => {
      ws.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] }));
    });
    ws.on("message", (data) => {
      const parsed = JSON.parse(data.toString()) as unknown;
      for (const msg of Array.isArray(parsed) ? parsed : [parsed]) {
        const m = msg as { _tag?: string; exit?: { _tag: string; value?: unknown; cause?: unknown } };
        if (m._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
        if (m._tag !== "Exit" || m.exit === undefined) continue;
        clearTimeout(timer);
        ws.close();
        if (m.exit._tag === "Success") return resolve({ ok: true, value: m.exit.value });
        const causes = (Array.isArray(m.exit.cause) ? m.exit.cause : [m.exit.cause]) as {
          _tag?: string;
          error?: { _tag?: string };
        }[];
        const fail = causes.find((c) => c?._tag === "Fail");
        return resolve({ ok: false, tag: fail?.error?._tag ?? `unrecognised: ${JSON.stringify(m.exit.cause).slice(0, 200)}` });
      }
    });
    ws.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

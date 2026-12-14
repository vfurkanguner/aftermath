import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import WebSocket from "ws";

const TERMINAL_TYPES = ["turn-completed", "turn-failed", "turn-interrupted"];
/**
 * One rpc's answer. 15 s, as phase 14's: under a loaded whole-suite run (load average 50+), three
 * apps on different workers all went 5 s without answering a `GetCard` in the same second (a
 * host stall, not the app), and their tests failed on the helper's own limit.
 */
const RPC_TIMEOUT_MS = 15_000;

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
/** An exit with the failure's own fields (e.g. `reason`), for tests that judge them. */
export type RpcDetailedExit =
  | { ok: true; value: unknown }
  | { ok: false; tag: string; error: Record<string, unknown> | undefined };

export type RpcSession = {
  call: (tag: string, payload: unknown) => Promise<RpcDetailedExit>;
  close: () => void;
};

/**
 * One raw Effect RPC socket to the app's server, bypassing the renderer, for several calls
 * that must share a connection (an upload lives as long as its socket). The token stays in
 * this process only.
 */
export async function rpcSession(page: Page, path = "/rpc"): Promise<RpcSession> {
  const { serverUrl, token } = await page.evaluate(() => {
    const a = (window as unknown as { aftermath: { serverUrl: string; token: string } }).aftermath;
    return { serverUrl: a.serverUrl, token: a.token };
  });
  // `path`: another RPC server on the same origin (a host window's own `/remote/<hostId>/local`).
  const url = new URL(path, serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("token", token);
  const ws = new WebSocket(url.toString());
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const pending = new Map<string, (exit: RpcDetailedExit) => void>();
  ws.on("message", (data) => {
    const parsed = JSON.parse(data.toString()) as unknown;
    for (const msg of Array.isArray(parsed) ? parsed : [parsed]) {
      const m = msg as {
        _tag?: string;
        requestId?: string;
        exit?: { _tag: string; value?: unknown; cause?: unknown };
      };
      if (m._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
      if (m._tag !== "Exit" || m.exit === undefined) continue;
      const done = pending.get(String(m.requestId));
      if (done === undefined) continue;
      pending.delete(String(m.requestId));
      if (m.exit._tag === "Success") {
        done({ ok: true, value: m.exit.value });
        continue;
      }
      const causes = (Array.isArray(m.exit.cause) ? m.exit.cause : [m.exit.cause]) as {
        _tag?: string;
        error?: { _tag?: string } & Record<string, unknown>;
      }[];
      const fail = causes.find((c) => c?._tag === "Fail");
      done({
        ok: false,
        tag: fail?.error?._tag ?? `unrecognised: ${JSON.stringify(m.exit.cause).slice(0, 200)}`,
        error: fail?.error,
      });
    }
  });
  let nextId = 0;
  const call = (tag: string, payload: unknown) =>
    new Promise<RpcDetailedExit>((resolve, reject) => {
      const id = String(++nextId);
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`rpc ${tag}: no Exit within ${RPC_TIMEOUT_MS} ms`));
      }, RPC_TIMEOUT_MS);
      pending.set(id, (exit) => {
        clearTimeout(timer);
        resolve(exit);
      });
      ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
  return { call, close: () => ws.close() };
}

/** One raw RPC call on its own socket. */
export async function rawRpc(page: Page, tag: string, payload: unknown): Promise<RpcExit> {
  const session = await rpcSession(page);
  try {
    const exit = await session.call(tag, payload);
    return exit.ok ? exit : { ok: false, tag: exit.tag };
  } finally {
    session.close();
  }
}

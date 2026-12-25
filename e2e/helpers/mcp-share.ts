import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { p10Diag, type P10Env } from "./phase10";
import { echoedOptions, sendRpc, waitTurnEnd } from "./phase9";
import type { Timing } from "./perf";

/*
 * T13 (spec §11.9, R22–R24): the default account's user-scope MCP servers shared with the other
 * accounts. Every test writes a FAKE `~/.claude.json` into its scratch home only (phase 9's
 * `seedHome` leaves a mode-000 canary there, which these helpers replace); the owner's real file
 * is never read. `Account.mcpShare` is memory-only and null until the account's first turn (T13
 * review M3): every assertion on `account-mcp-share` runs a turn on that account first.
 */

export const MCP_SHARE_FILE = ".claude.json";
export const MCP_SHARE_FILE_MAX_BYTES = 16 * 1024 * 1024;
export const MCP_SHARED_SERVERS_MAX = 64;
export const MCP_SHARE_REASONS = ["missing", "unreadable", "too-large", "invalid-json", "not-object", "no-servers"] as const;
export type McpShareReason = (typeof MCP_SHARE_REASONS)[number];

/** Budgets (Global Constraints table, T13 rows). */
export const MCP_SHARE_RESOLVE_WARM_P95_MS = 2;
export const MCP_SHARE_PARSE_MS = 120;
/** H */
export const MCP_SHARE_DEFAULT_READS = 0;
/** H */
export const MCP_SECRET_CANARY_HITS = 0;
export const MCP_WARM_TURNS = 20;
export const MCP_DEFAULT_TURNS = 10;
export const MCP_PARSE_FILE_BYTES = 8 * 1024 * 1024;
export const MCP_PARSE_SERVERS = 40;

/** The log line's shape (`[server] accounts: mcp share <tag> count=<n> dropped=<m>`). */
export const MCP_LOG = (tag: string): RegExp => new RegExp(`mcp share ${tag} count=\\d+ dropped=\\d+`);

/** Two fake servers (stdio and http) plus a project-scoped one that must never be shared. */
export function fakeClaudeJson(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    numStartups: 3,
    projects: { "/scratch/project": { mcpServers: { projectOnly: { command: "/bin/echo", args: ["project"] } } } },
    mcpServers: {
      alpha: { command: "/bin/echo", args: ["alpha"] },
      beta: { type: "http", url: "http://127.0.0.1:9/mcp" },
      ...extra,
    },
  };
}

/** Writes the scratch home's `~/.claude.json` (a JSON value, or raw text), replacing any canary. */
export function writeSharedMcp(home: string, content: unknown): string {
  const path = join(home, MCP_SHARE_FILE);
  if (existsSync(path)) {
    chmodSync(path, 0o600);
    rmSync(path, { force: true });
  }
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content, null, 2), { mode: 0o600 });
  return path;
}

export function removeSharedMcp(home: string): void {
  const path = join(home, MCP_SHARE_FILE);
  if (existsSync(path)) chmodSync(path, 0o600);
  rmSync(path, { force: true });
}

/** The SDK option the adapter should have built from these servers: the echo digest (R24). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
export const mcpDigest = (servers: Record<string, unknown>): string => createHash("sha256").update(canonicalJson(servers)).digest("hex");

export type McpEcho = { names: string[]; digest: string } | null;

/** One `echo-options` turn on `threadId`; returns the echo's `mcp` field. */
export async function mcpEchoTurn(e: P10Env, threadId: string): Promise<McpEcho> {
  const turnId = await sendRpc(e.page, threadId, "echo-options");
  const end = await waitTurnEnd(e.dataDir, threadId, turnId);
  expect(end.type, `echo-options turn ended ${end.type}`).toBe("turn-completed");
  const echo = echoedOptions(e.dataDir, threadId, turnId) as unknown as { mcp?: McpEcho };
  expect(echo, "the echo carries an mcp field (T13)").toHaveProperty("mcp");
  return echo.mcp ?? null;
}

/** Opens the account's MCP servers line from its menu (a second open would close it). */
export const showMcpShare = async (page: Page, accountId: string): Promise<Locator> => {
  const row = mcpShareRow(page, accountId);
  if ((await row.count()) === 0) {
    await page.getByTestId(`account-more-${accountId}`).click();
    await page.getByTestId(`account-setup-${accountId}`).click();
  }
  return row;
};
export const mcpShareRow = (page: Page, accountId: string): Locator => page.getByTestId(`account-row-${accountId}`).getByTestId("account-mcp-share");

export type McpShareDiag = { fileReads: number; resolveMs: Timing };
export async function mcpShareDiag(page: Page): Promise<McpShareDiag> {
  const d = (await p10Diag(page)) as unknown as { mcpShare?: McpShareDiag };
  if (d.mcpShare === undefined) throw new Error("GetDiagnostics has no mcpShare field (T13 commit B)");
  return d.mcpShare;
}

/** Bytes and mtime of the fake file (the server must never write it). */
export function fileFacts(path: string): { sha256: string; mtimeMs: number } {
  return { sha256: createHash("sha256").update(readFileSync(path)).digest("hex"), mtimeMs: statSync(path).mtimeMs };
}

/** Siblings `.claude.json.*` (a temp or backup file the server must never make). */
export const siblingsOf = (home: string): string[] => readdirSync(home).filter((n) => n.startsWith(`${MCP_SHARE_FILE}.`));

/** Every regular file below `dir` (symlinks not followed). */
export function filesBelow(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(d, n);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** How many of `canaries` occur in `bytes` (as UTF-8 and as UTF-16LE, the two encodings a DB or log may hold). */
export function canaryHits(bytes: Buffer, canaries: readonly string[]): string[] {
  return canaries.filter((c) => bytes.includes(Buffer.from(c, "utf8")) || bytes.includes(Buffer.from(c, "utf16le")));
}

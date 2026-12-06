import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { connectionOf, type McpConnection } from "@aftermath/contracts";

/*
 * MCP Apps (spec 2026-12-07 §3.3): a view's server found by name in the configs the agent's CLI
 * reads (the repo's `.mcp.json`, then the user's `~/.claude.json`, its project entry before its
 * global list), for a view whose turn's connection is no longer in memory (a restart). `${VAR}` and
 * `${VAR:-default}` are expanded from the server's env, as the CLI does. Read on demand, never kept.
 */

const MAX_CONFIG_BYTES = 8 * 1024 * 1024;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const readJson = async (path: string): Promise<Record<string, unknown> | null> => {
  try {
    const text = await readFile(path, "utf8");
    if (text.length > MAX_CONFIG_BYTES) return null;
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

export const expandVars = (text: string, env: Readonly<Record<string, string | undefined>>): string =>
  text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, fallback: string | undefined) => env[name] ?? fallback ?? "");

const expandDeep = (value: unknown, env: Readonly<Record<string, string | undefined>>): unknown => {
  if (typeof value === "string") return expandVars(value, env);
  if (Array.isArray(value)) return value.map((v) => expandDeep(v, env));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandDeep(v, env)]));
  return value;
};

/** The configured server entries of a project, in the CLI's precedence (first wins on a name). */
export const configuredServers = async (
  projectPath: string,
  home = homedir(),
): Promise<ReadonlyArray<{ readonly name: string; readonly source: "repo" | "user-project" | "user"; readonly config: Record<string, unknown> }>> => {
  const out: Array<{ name: string; source: "repo" | "user-project" | "user"; config: Record<string, unknown> }> = [];
  const add = (servers: unknown, source: "repo" | "user-project" | "user") => {
    if (!isRecord(servers)) return;
    for (const [name, config] of Object.entries(servers)) {
      if (isRecord(config) && !out.some((s) => s.name === name)) out.push({ name, source, config });
    }
  };
  const user = await readJson(join(home, ".claude.json"));
  const projects = user !== null && isRecord(user["projects"]) ? user["projects"] : {};
  const projectEntry = projects[projectPath];
  add(isRecord(projectEntry) ? projectEntry["mcpServers"] : undefined, "user-project");
  add((await readJson(join(projectPath, ".mcp.json")))?.["mcpServers"], "repo");
  add(user?.["mcpServers"], "user");
  return out;
};

/** A configured server's connection by name; null when none or not dialable. */
export const configuredConnection = async (projectPath: string, server: string, env = process.env): Promise<McpConnection | null> => {
  const found = (await configuredServers(projectPath)).find((s) => s.name === server);
  return found === undefined ? null : connectionOf(expandDeep(found.config, env));
};

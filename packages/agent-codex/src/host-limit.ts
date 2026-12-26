/*
 * A sandboxed turn held to the project's allowed hosts (`SandboxPolicy.allowedHosts`): Codex merges
 * the turn's profile with its own config and rules, and any of these would open more hosts than the
 * list (seen on 0.138.0, 0.150.0 and 0.180.0). None can be overridden from the turn's config, so a
 * turn that finds one is refused.
 */
import { AgentError } from "@aftermath/contracts";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CODEX_PROFILE, NETWORK_PROXY_FEATURE } from "./map.js";
import type { RpcClient } from "./rpc.js";

const HINT = "or turn Allowed hosts off for this project.";
export const HOST_LIMIT_CONFIG_MESSAGE = `Your Codex config.toml has its own network settings (features.${NETWORK_PROXY_FEATURE} or permissions.${CODEX_PROFILE}), which could open more than this project's allowed hosts. Remove them there, ${HINT}`;
export const hostLimitRulesMessage = (file: string): string =>
  `The Codex rules file ${file} has a network_rule, which could open more than this project's allowed hosts. Remove it there, ${HINT}`;
export const hostLimitUnreadableMessage = (path: string): string =>
  `The Codex rules in ${path} could not be read, so this project's allowed hosts could not be guaranteed. Make them readable, ${HINT}`;
export const HOST_LIMIT_OFF_MESSAGE = `This Codex did not turn on its network filter, so this project's allowed hosts would not be enforced. Update the Codex CLI, ${HINT}`;

const refuse = (message: string): AgentError => new AgentError({ message, reason: "sandbox-unavailable" });
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `config` (a `config/read` answer's) has network settings Codex would merge into the turn's. */
export const configWidensHosts = (config: unknown): boolean => {
  if (!isRecord(config)) return false;
  const { features, permissions } = config;
  const proxy = isRecord(features) ? features[NETWORK_PROXY_FEATURE] : undefined;
  if (isRecord(proxy) && Object.entries(proxy).some(([key, value]) => key !== "enabled" && value !== null)) return true;
  const profile = isRecord(permissions) ? permissions[CODEX_PROFILE] : undefined;
  return profile !== undefined && profile !== null;
};

const SYSTEM_CODEX_DIR = "/etc/codex";
const RULES_DIR = "rules";
const RULES_SUFFIX = ".rules";

/** The folders Codex reads rules from: its home, the machine's, and `.codex` from `cwd` upwards. */
export const rulesDirs = (cwd: string, codexHome: string | null): ReadonlyArray<string> => {
  const dirs = [...(codexHome === null ? [] : [codexHome]), SYSTEM_CODEX_DIR];
  for (let dir = cwd; ; dir = dirname(dir)) {
    dirs.push(join(dir, ".codex"));
    if (dirname(dir) === dir) break;
  }
  return [...new Set(dirs)].map((dir) => join(dir, RULES_DIR));
};

const isMissing = (error: unknown): boolean => isRecord(error) && (error["code"] === "ENOENT" || error["code"] === "ENOTDIR");
const mentionsNetworkRule = (text: string): boolean =>
  text.split("\n").some((line) => !line.trimStart().startsWith("#") && line.includes("network_rule"));

/** Refuses when a rules file in `dirs` has a `network_rule`, or one cannot be read. */
export const assertNoNetworkRules = async (dirs: ReadonlyArray<string>): Promise<void> => {
  for (const dir of dirs) {
    let names: ReadonlyArray<string>;
    try {
      names = await readdir(dir);
    } catch (error) {
      if (isMissing(error)) continue;
      throw refuse(hostLimitUnreadableMessage(dir));
    }
    for (const name of names.filter((n) => n.endsWith(RULES_SUFFIX))) {
      const file = join(dir, name);
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch {
        throw refuse(hostLimitUnreadableMessage(file));
      }
      if (mentionsNetworkRule(text)) throw refuse(hostLimitRulesMessage(file));
    }
  }
};

/** Before the thread starts: nothing in Codex's own settings may widen the list. */
export const assertHostsNotWidened = async (client: RpcClient, cwd: string, codexHome: string | null): Promise<void> => {
  let read: { readonly config?: unknown };
  try {
    read = await client.request<{ config?: unknown }>("config/read", { cwd });
  } catch {
    throw refuse(HOST_LIMIT_OFF_MESSAGE);
  }
  if (!isRecord(read?.config)) throw refuse(HOST_LIMIT_OFF_MESSAGE);
  if (configWidensHosts(read.config)) throw refuse(HOST_LIMIT_CONFIG_MESSAGE);
  await assertNoNetworkRules(rulesDirs(cwd, codexHome));
};

const FEATURE_PAGE = 200;
const FEATURE_PAGES_MAX = 20;

/**
 * Once the thread exists: Codex reports the filter as on for it. The feature is experimental; a
 * version that renames or drops it would ignore the list without a word.
 */
export const assertHostFilterOn = async (client: RpcClient, codexThreadId: string): Promise<void> => {
  let cursor: string | null = null;
  try {
    for (let page = 0; page < FEATURE_PAGES_MAX; page++) {
      const list: { readonly data?: unknown; readonly nextCursor?: unknown } = await client.request("experimentalFeature/list", {
        threadId: codexThreadId,
        limit: FEATURE_PAGE,
        cursor,
      });
      const feature = (Array.isArray(list?.data) ? list.data : []).find((f) => isRecord(f) && f["name"] === NETWORK_PROXY_FEATURE);
      if (feature !== undefined) {
        if (feature.enabled === true) return;
        break;
      }
      if (typeof list?.nextCursor !== "string") break;
      cursor = list.nextCursor;
    }
  } catch {
    // Refused below: a Codex that cannot say is not trusted to filter.
  }
  throw refuse(HOST_LIMIT_OFF_MESSAGE);
};

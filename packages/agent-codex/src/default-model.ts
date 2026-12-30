import type { CodexAccount, ModelListResult } from "./protocol.js";
import type { RpcClient } from "./rpc.js";

/*
 * "Default" is Codex's own choice: the `model` of its config.toml, else the one it picks for the
 * account. A config.toml that names a model the ChatGPT account does not have fails every turn, so
 * such a chat runs the model Codex marks as the account's default instead, and says so.
 */

export interface DefaultModel {
  readonly model: string;
  readonly label: string;
  /** The model config.toml names. */
  readonly configured: string;
}

/** Codex's own provider: another one (a proxy, a local server) has models the account does not list. */
const OPENAI_PROVIDER = "openai";
const MAX_PAGES = 10;

export const defaultModelNotice = (d: DefaultModel): string =>
  `Codex's config.toml names ${d.configured}, which this account does not have, so Default runs ${d.label}. Pick a model in the composer to use another.`;

/** The model "Default" must run instead of config.toml's; null when Codex's own choice stands or cannot be checked. */
export const readDefaultModel = async (client: RpcClient, cwd: string): Promise<DefaultModel | null> => {
  const { config } = await client.request<{ config?: { model?: unknown; model_provider?: unknown } }>("config/read", { cwd });
  const configured = config?.model;
  const provider = config?.model_provider ?? OPENAI_PROVIDER;
  if (typeof configured !== "string" || configured === "" || provider !== OPENAI_PROVIDER) return null;
  const { account } = await client.request<{ account?: CodexAccount }>("account/read", {});
  if (account?.type !== "chatgpt") return null;
  let fallback: DefaultModel | null = null;
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    // Hidden ones too: a config.toml may name one the picker does not show.
    const list: ModelListResult = await client.request<ModelListResult>("model/list", { includeHidden: true, ...(cursor === null ? {} : { cursor }) });
    for (const m of list.data) {
      const model = m.model ?? m.id;
      if (model === configured || m.id === configured) return null;
      if (m.isDefault === true && fallback === null) fallback = { model, label: m.displayName ?? model, configured };
    }
    cursor = list.nextCursor ?? null;
    if (cursor === null) return fallback;
  }
  // More pages than read: the configured model may be on one of them.
  return null;
};

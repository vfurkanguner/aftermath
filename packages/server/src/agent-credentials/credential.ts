import {
  API_KEY_FIELD_MAX,
  API_KEY_PROVIDER_INFO,
  type AccountStatus,
  type AgentAuthMethod,
  type AgentAuthSummary,
  type AgentKeyTest,
  type ApiKeyProvider,
} from "@aftermath/contracts";

/*
 * Agent credentials, the pure part: which fields a key takes, the env a turn gets from it, and the
 * sign-in summary the Machines list shows. Nothing here logs; no message carries a value.
 */

export type KeyFields = Readonly<Record<string, string>>;

/** The field a stored key is refused for (its name, never its value), or `null` when it is sound. */
export const invalidField = (provider: ApiKeyProvider, fields: KeyFields): string | null => {
  const known = new Set(API_KEY_PROVIDER_INFO[provider].fields.map((f) => f.name));
  const extra = Object.keys(fields).find((name) => !known.has(name));
  if (extra !== undefined) return extra;
  for (const field of API_KEY_PROVIDER_INFO[provider].fields) {
    const value = fields[field.name];
    if (value === undefined || value.trim() === "") {
      if (field.optional === true) continue;
      return field.name;
    }
    if (value.length > API_KEY_FIELD_MAX) return field.name;
    // One-line values carry no control characters (a pasted key with a trailing newline is trimmed).
    if (field.multiline !== true && /[\u0000-\u001f\u007f]/.test(value.trim())) return field.name;
  }
  if (provider === "vertex") {
    const json = serviceAccountOf(fields.serviceAccountJson ?? "");
    if (json === null) return "serviceAccountJson";
  }
  return null;
};

/** A service account key's JSON, or `null` when it is not one. */
export const serviceAccountOf = (raw: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const o = parsed as Record<string, unknown>;
    return typeof o.client_email === "string" && typeof o.private_key === "string" ? o : null;
  } catch {
    return null;
  }
};

/** The fields as stored: trimmed one-line values, empty optional ones left out. */
export const normalizedFields = (provider: ApiKeyProvider, fields: KeyFields): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const field of API_KEY_PROVIDER_INFO[provider].fields) {
    const value = fields[field.name];
    if (value === undefined) continue;
    const v = field.multiline === true ? value : value.trim();
    if (v.trim() === "") continue;
    out[field.name] = v;
  }
  return out;
};

/** The non-secret fields, shown back in Settings. */
export const detailsOf = (provider: ApiKeyProvider, fields: KeyFields): Record<string, string> =>
  Object.fromEntries(
    API_KEY_PROVIDER_INFO[provider].fields
      .filter((f) => !f.secret && fields[f.name] !== undefined)
      .map((f) => [f.name, fields[f.name] as string]),
  );

/**
 * Every env name a stored credential can set on a turn. The Claude adapter lets exactly these past
 * its credential strip (`agent-claude` `AGENT_CREDENTIAL_ENV_KEYS` must equal this list).
 */
export const CREDENTIAL_TURN_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_USE_BEDROCK",
  "AWS_REGION",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "CLAUDE_CODE_USE_VERTEX",
  "CLOUD_ML_REGION",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "GOOGLE_APPLICATION_CREDENTIALS",
] as const;

/**
 * The env a turn gets from a stored key: the provider's own variables, as the Claude Code CLI reads
 * them. Vertex needs its service account as a file: `vertexKeyFile` is where the service wrote it.
 */
export const turnEnvOf = (provider: ApiKeyProvider, fields: KeyFields, vertexKeyFile: string | null): Record<string, string> => {
  switch (provider) {
    case "anthropic":
      return fields.apiKey === undefined ? {} : { ANTHROPIC_API_KEY: fields.apiKey };
    case "bedrock":
      return {
        CLAUDE_CODE_USE_BEDROCK: "1",
        ...(fields.region === undefined ? {} : { AWS_REGION: fields.region }),
        ...(fields.accessKeyId === undefined ? {} : { AWS_ACCESS_KEY_ID: fields.accessKeyId }),
        ...(fields.secretAccessKey === undefined ? {} : { AWS_SECRET_ACCESS_KEY: fields.secretAccessKey }),
        ...(fields.sessionToken === undefined ? {} : { AWS_SESSION_TOKEN: fields.sessionToken }),
      };
    case "vertex":
      return {
        CLAUDE_CODE_USE_VERTEX: "1",
        ...(fields.region === undefined ? {} : { CLOUD_ML_REGION: fields.region }),
        ...(fields.projectId === undefined ? {} : { ANTHROPIC_VERTEX_PROJECT_ID: fields.projectId }),
        ...(vertexKeyFile === null ? {} : { GOOGLE_APPLICATION_CREDENTIALS: vertexKeyFile }),
      };
  }
};

export const SETTINGS_PLACE = "Settings › Agent account";

export interface SummaryInput {
  readonly method: AgentAuthMethod | null;
  readonly provider: ApiKeyProvider | null;
  readonly lastTest: AgentKeyTest | null;
  readonly managed: boolean;
  readonly subscriptionAllowed: boolean;
  readonly subscriptionStatus: AccountStatus;
}

/** Which method the host uses and whether its agents can sign in, with the fix when they cannot. */
export const summarize = (s: SummaryInput): AgentAuthSummary => {
  const needed = (method: AgentAuthMethod | null, fix: string): AgentAuthSummary => ({
    method,
    provider: method === "api-key" ? s.provider : null,
    state: "needed",
    fix,
  });
  const subscription = (method: AgentAuthMethod | null): AgentAuthSummary => {
    if (s.subscriptionStatus === "ok") return { method: "subscription", provider: null, state: "ready", fix: null };
    if (s.subscriptionStatus === "needs-login")
      return needed(method, `Sign in with your Claude account in ${SETTINGS_PLACE}, or use an API key`);
    return { method, provider: null, state: "unknown", fix: null };
  };
  switch (s.method) {
    case "api-key":
      if (s.provider === null) return needed("api-key", `Add an API key in ${SETTINGS_PLACE}`);
      if (s.lastTest !== null && !s.lastTest.ok)
        return needed("api-key", `The API key did not work: replace it in ${SETTINGS_PLACE}`);
      return { method: "api-key", provider: s.provider, state: "ready", fix: null };
    case "subscription":
      if (!s.subscriptionAllowed)
        return needed("subscription", `Claude sign-in is not offered on this managed host: add an API key in ${SETTINGS_PLACE}`);
      return subscription("subscription");
    case null:
      if (s.managed && !s.subscriptionAllowed) return needed(null, `Choose how agents sign in: add an API key in ${SETTINGS_PLACE}`);
      return subscription(null);
  }
};

/*
 * The Antigravity adapter: Google's own, unmodified Antigravity CLI (`agy`, on PATH) run as an ACP
 * agent (`agy acp`) through the generic ACP client (`@aftermath/agent-acp`). Google's Antigravity
 * terms (Section 6) permit exactly this: the unmodified harness wrapped by a third-party UI over
 * ACP. Aftermath never ships or patches a runtime, never reads agy's credentials (its Google login
 * sits in the OS keyring, agy's own), and never talks to Google's models other than through agy.
 *
 * Sign-in, per account (`AntigravitySignIn`, from the server):
 * - `google`: agy's own login (`agy login` in an account terminal; remote: `--no-browser` and
 *   paste the code from Google's page). Nothing of it passes through Aftermath.
 * - `gemini-api-key`: a Gemini API key, sealed by the server and opened per spawn into the child's
 *   `GEMINI_API_KEY` (ACP method `gemini-api-key`).
 * - `vertex`: Gemini Enterprise Agent Platform (formerly Vertex AI): project and location, with
 *   Application Default Credentials (agy reads them), or an API key (ACP method `agent-platform`).
 * Inherited Google credential names never reach the child: the account alone decides.
 */
import { execFile } from "node:child_process";
import { type AcpAdapterOptions, type AcpAgentSpec, makeAcpAdapter } from "@aftermath/agent-acp";
import {
  type AccountContext,
  type AccountRecipe,
  AgentError,
  type AgentAdapter,
  type AgentInfo,
  FIVE_HOUR_MODEL_WINDOW_PREFIX,
  isAccountStrippedEnvKey,
  isAgentChildDeniedEnvKey,
  MODEL_WINDOW_PREFIX,
  type PlanUsageReport,
  type PlanUsageWindow,
  PRIVATE_ENV_PREFIX,
  SANDBOX_ENV_KEYS,
  type SandboxPolicy,
  type TurnContext,
} from "@aftermath/contracts";
import { Effect } from "effect";

/** Google's Antigravity CLI (on PATH; Settings offers Google's installer when it is missing). */
export const ANTIGRAVITY_COMMAND = "agy";
export const ANTIGRAVITY_ACP_ARGS = ["acp"] as const;

export const ANTIGRAVITY_INFO: AgentInfo = {
  id: "antigravity",
  label: "Antigravity",
  models: [{ id: "default", label: "Default" }],
  scripted: false,
};

/**
 * Env names that would pick another Google credential, project or billing than the account's:
 * stripped from every Antigravity child and account terminal (the account adds its own).
 */
export const ANTIGRAVITY_CREDENTIAL_ENV_KEYS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AGY_ADC_AUTH",
] as const;

export type AntigravitySignIn =
  | { readonly method: "google" }
  | { readonly method: "gemini-api-key"; readonly apiKey: string }
  | { readonly method: "vertex"; readonly project: string; readonly location: string; readonly apiKey: string | null };

/** The ACP auth method each sign-in uses; null: agy's own cached Google login. */
export const ACP_AUTH_METHODS = { google: null, "gemini-api-key": "gemini-api-key", vertex: "agent-platform" } as const;

/** The env a sign-in adds to the child (secrets: never logged, never stored in plain text). */
export const signInEnv = (signIn: AntigravitySignIn): Record<string, string> => {
  switch (signIn.method) {
    case "google":
      return {};
    case "gemini-api-key":
      return { GEMINI_API_KEY: signIn.apiKey };
    case "vertex":
      return {
        GOOGLE_CLOUD_PROJECT: signIn.project,
        GOOGLE_CLOUD_LOCATION: signIn.location,
        ...(signIn.apiKey === null ? { AGY_ADC_AUTH: "true" } : { GOOGLE_API_KEY: signIn.apiKey, GOOGLE_GENAI_USE_VERTEXAI: "true" }),
      };
  }
};

export const antigravityAccountRecipe: AccountRecipe = {
  // agy keeps its login in the OS keyring, not a config dir: an account adds no env of its own.
  env: () => ({}),
  // Google's page shows the code to paste (`--no-browser`) on a remote server.
  authArgv: (action) => (action === "status" ? ["login", "--status"] : action === "login-code" ? ["login", "--no-browser"] : [action]),
  // Nothing of `~/.gemini` is shared: agy reads its own rules, skills and MCP config there.
  sharedEntries: [],
};

export const ANTIGRAVITY_MISSING_MESSAGE = "The Antigravity CLI (agy) is not installed (install it in Settings › Accounts).";
export const ANTIGRAVITY_SIGN_IN_MESSAGE =
  "Antigravity is not signed in. Sign in with Google in Settings › Accounts, or give the account a Gemini API key or a Vertex AI project.";

const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];
const isCredentialKey = (key: string): boolean => (ANTIGRAVITY_CREDENTIAL_ENV_KEYS as ReadonlyArray<string>).includes(key);

/**
 * The child's env, as Codex's (`codexEnv`): the owner's env on an owner chat, an allowlist on a
 * sandboxed card or review turn; never an `AFTERMATH_*` setting, a stripped credential or routing
 * key, an inherited `GIT_*` key, or an inherited Google credential. Then the project's own vars
 * (minus those names), the account's sign-in and the turn's `agentEnv`.
 */
export const antigravityEnv = (
  ctx: Pick<TurnContext, "agentEnv" | "agentEnvAllow" | "projectEnv">,
  base: Readonly<Record<string, string | undefined>>,
  signIn: AntigravitySignIn,
): Record<string, string> => {
  const env: Record<string, string> = {};
  const allow = ctx.agentEnvAllow === undefined ? null : new Set<string>([...SANDBOX_ENV_KEYS, ...PROXY_ENV_KEYS, ...ctx.agentEnvAllow]);
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (allow !== null && !allow.has(key)) continue;
    if (isAgentChildDeniedEnvKey(key) || isCredentialKey(key)) continue;
    env[key] = value;
  }
  const project = Object.fromEntries(
    Object.entries(ctx.projectEnv ?? {}).filter(([key]) => !isCredentialKey(key) && !key.startsWith(PRIVATE_ENV_PREFIX) && !isAccountStrippedEnvKey(key)),
  );
  return { ...env, ...project, ...signInEnv(signIn), ...ctx.agentEnv };
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** A window nobody has used yet reports the epoch as its reset: it has none. */
const resetOf = (value: unknown): string | null => (typeof value === "string" && Date.parse(value) > 0 ? value : null);

/**
 * agy 1.5.22's own report: `command.data.groups`, each group a separate allowance with a 5-hour and
 * a weekly bucket. Gemini's are the account's `five_hour` and `seven_day` windows; another group's
 * ("Claude and GPT models") are windows of that group. `null` when the report has no groups.
 */
const groupWindows = (json: unknown): ReadonlyArray<PlanUsageWindow> | null => {
  const root = asRecord(json);
  const groups = asRecord(asRecord(root?.["command"])?.["data"])?.["groups"];
  if (!Array.isArray(groups)) return null;
  return groups.flatMap((g: unknown) => {
    const group = asRecord(g);
    const name = typeof group?.["name"] === "string" ? group["name"] : "";
    const buckets = Array.isArray(group?.["buckets"]) ? (group["buckets"] as ReadonlyArray<unknown>) : [];
    return buckets.flatMap((b): PlanUsageWindow[] => {
      const bucket = asRecord(b);
      const left = bucket?.["remaining_fraction"];
      if (bucket === null || bucket["disabled"] === true || typeof left !== "number" || !Number.isFinite(left)) return [];
      const id = String(bucket["id"] ?? "");
      const length = bucket["window"] === "5h" || id.endsWith("-5h") ? "5h" : bucket["window"] === "weekly" || id.endsWith("-weekly") ? "weekly" : null;
      if (length === null) return [];
      const gemini = id.startsWith("gemini") || /gemini/i.test(name);
      const label = name.replace(/ models$/i, "").slice(0, 60) || "Other models";
      const window = gemini
        ? length === "5h" ? "five_hour" : "seven_day"
        : `${length === "5h" ? FIVE_HOUR_MODEL_WINDOW_PREFIX : MODEL_WINDOW_PREFIX}${label}`;
      const used = Math.round(100 - Math.min(1, Math.max(0, left)) * 100);
      // A sliver left is not used up.
      return [{ window, usedPct: left > 0 ? Math.min(99, used) : used, resetsAt: resetOf(bucket["reset_time"]) }];
    });
  });
};

/**
 * `agy usage --json` as plan windows: its groups (`groupWindows`), else, for a shape this build does
 * not know, read tolerantly: any entry with a used share (or remaining fraction) is a window.
 */
export const usageWindows = (json: unknown): ReadonlyArray<PlanUsageWindow> => {
  const grouped = groupWindows(json);
  if (grouped !== null) return grouped;
  const windows: PlanUsageWindow[] = [];
  const visit = (value: unknown, label: string, depth: number): void => {
    if (depth > 6 || windows.length >= 20) return;
    if (Array.isArray(value)) {
      value.forEach((item, i) => visit(item, label, depth + 1));
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const record = value as Record<string, unknown>;
    const name = [record["model"], record["name"], record["label"], record["displayName"], record["id"]].find((v) => typeof v === "string") as string | undefined;
    const pct = (v: unknown, scale: number): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.min(100, Math.max(0, v * scale)) : null);
    const used =
      pct(record["usedPercent"], 1) ??
      pct(record["usedPct"], 1) ??
      pct(record["percentUsed"], 1) ??
      (typeof record["remainingFraction"] === "number" ? 100 - pct(record["remainingFraction"], 100)! : null) ??
      (typeof record["remainingPercent"] === "number" ? 100 - pct(record["remainingPercent"], 1)! : null);
    if (used !== null) {
      const reset = [record["resetTime"], record["resetsAt"], record["resetAt"]].find((v) => typeof v === "string") as string | undefined;
      windows.push({ window: (name ?? label).slice(0, 80) || "Quota", usedPct: Math.round(used), resetsAt: reset ?? null });
      return;
    }
    for (const [key, child] of Object.entries(record)) visit(child, name ?? key, depth + 1);
  };
  visit(json, "Quota", 0);
  return windows;
};

export interface AntigravityAdapterOptions extends AcpAdapterOptions {
  /** The account's sign-in (keys opened from their seal per spawn). Absent: agy's own login. */
  readonly signIn?: (account: AccountContext) => Promise<AntigravitySignIn>;
  /** Confines a sandboxed turn's `agy acp` (seatbelt, bubblewrap); null where it cannot. */
  readonly confine?: AcpAgentSpec["confine"];
  /** The process env the child env is built from (tests). */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  /** Runs `agy usage --json` (tests pass a fake); resolves with its stdout. */
  readonly runUsage?: (env: Record<string, string>) => Promise<string>;
}

export const USAGE_TIMEOUT_MS = 30_000;

const defaultRunUsage = (env: Record<string, string>): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(ANTIGRAVITY_COMMAND, ["usage", "--json"], { env, timeout: USAGE_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error !== null) reject(error);
      else resolve(stdout);
    });
  });

export const makeAntigravityAdapter = (opts: AntigravityAdapterOptions = {}): AgentAdapter => {
  const baseEnv = opts.baseEnv ?? process.env;
  const signInOf = (account: AccountContext): Promise<AntigravitySignIn> => opts.signIn?.(account) ?? Promise.resolve({ method: "google" });
  const spec: AcpAgentSpec = {
    info: ANTIGRAVITY_INFO,
    accountRecipe: antigravityAccountRecipe,
    command: ANTIGRAVITY_COMMAND,
    args: ANTIGRAVITY_ACP_ARGS,
    missingMessage: ANTIGRAVITY_MISSING_MESSAGE,
    signInMessage: ANTIGRAVITY_SIGN_IN_MESSAGE,
    env: async (ctx) => antigravityEnv(ctx, baseEnv, await signInOf(ctx.account)),
    // Aftermath's own MCP servers: the same env without the sign-in (no opened key, no project).
    upstreamEnv: (ctx) => antigravityEnv(ctx, baseEnv, { method: "google" }),
    // agy's own permission rules and MCP servers (`~/.gemini/config`) apply before it asks.
    ownRulesBypassGate: true,
    authMethod: async (account) => ACP_AUTH_METHODS[(await signInOf(account)).method],
    // Ask before edits and commands (every ask reaches Aftermath's gate), or plan.
    modeFor: (ctx) => (ctx.planMode === true ? "plan" : "default"),
    ...(opts.confine === undefined ? {} : { confine: opts.confine }),
  };
  const adapter = makeAcpAdapter(spec, opts);
  const runUsage = opts.runUsage ?? defaultRunUsage;
  const planUsage = (account: AccountContext): Effect.Effect<PlanUsageReport, AgentError> =>
    Effect.tryPromise({
      try: async () => {
        const signIn = await signInOf(account);
        // A key is billed per use: no plan allowance to show.
        if (signIn.method !== "google") return { available: false, windows: [], extraUsage: null } satisfies PlanUsageReport;
        const out = await runUsage(antigravityEnv({ agentEnv: {} }, baseEnv, signIn));
        let json: unknown;
        try {
          json = JSON.parse(out);
        } catch {
          throw new Error("agy usage did not answer in JSON (it needs Antigravity 1.5.22 or later)");
        }
        const windows = usageWindows(json);
        if (windows.length === 0) throw new Error("agy usage reported no plan allowance");
        return { available: true, windows, extraUsage: null } satisfies PlanUsageReport;
      },
      catch: (error) => new AgentError({ message: error instanceof Error ? error.message : String(error) }),
    });
  const { info: _info, ...rest } = adapter;
  return {
    ...rest,
    // The account's models, as the ACP adapter reads them from its sessions.
    get info() {
      return adapter.info;
    },
    planUsage,
  };
};

export type { SandboxPolicy };

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AccountStatus,
  type AgentAuthMethod,
  type AgentAuthSummary,
  AgentCredentialFailed,
  type AgentCredentialState,
  type AgentKeyTest,
  type ApiKeyProvider,
  type TerminalInfo,
  type TerminalUnavailable,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Sealer } from "../auth/sealed.js";
import { detailsOf, invalidField, type KeyFields, normalizedFields, summarize, turnEnvOf } from "./credential.js";

/*
 * Agent account (Settings): how this host's agents authenticate, an API key or the owner's own
 * Claude subscription signed in to the official CLI (`agent-credentials.ts` in contracts).
 *
 * - The key is sealed with the host's data key before it is written; it is opened only to build a
 *   turn's env (`turnEnv`) and to Test it. It never leaves this host: no RPC answer carries it, the
 *   control plane is never told it, and no log line names it (logs say the call and the provider).
 * - The subscription: Aftermath runs the CLI's own `auth login` in a terminal and its `auth status`
 *   (through the accounts service, the default account); it never reads the CLI's files.
 * - On a managed host, the subscription is offered only when the control plane's switch is on.
 */

const log = (line: string) => Effect.sync(() => console.error(`[agent-credential] ${line}`));

export type KeyTester = (provider: ApiKeyProvider, fields: KeyFields) => Promise<{ readonly ok: boolean; readonly message: string }>;

export interface AgentCredentialsConfig {
  readonly sql: SqlClient.SqlClient;
  readonly sealer: Sealer | undefined;
  /** A managed cloud host (`AFTERMATH_CONTROL_TOKEN` set). */
  readonly managed: boolean;
  /** The control plane's switch: Claude sign-in offered on this managed host. Unused elsewhere. */
  readonly subscriptionSwitch: () => boolean;
  /** The CLI's login status (the default Claude account), as last checked. */
  readonly subscriptionStatus: () => Effect.Effect<AccountStatus>;
  /** Runs the CLI's `auth status` again. */
  readonly checkSubscription: () => Effect.Effect<AccountStatus>;
  readonly openSignInTerminal: (
    action: "login" | "logout",
    size: { readonly cols: number; readonly rows: number },
  ) => Effect.Effect<TerminalInfo, TerminalUnavailable>;
  readonly tester: KeyTester;
  /** Where the Vertex service account file is written (the data dir, which no agent command reads). */
  readonly dataDir: string;
  readonly now?: () => number;
}

export interface AgentCredentialsService {
  readonly get: Effect.Effect<AgentCredentialState, AgentCredentialFailed>;
  readonly setKey: (provider: ApiKeyProvider, fields: KeyFields) => Effect.Effect<AgentCredentialState, AgentCredentialFailed>;
  readonly clearKey: Effect.Effect<AgentCredentialState, AgentCredentialFailed>;
  readonly setMethod: (method: AgentAuthMethod) => Effect.Effect<AgentCredentialState, AgentCredentialFailed>;
  readonly test: Effect.Effect<AgentCredentialState, AgentCredentialFailed>;
  readonly checkSignIn: Effect.Effect<AgentCredentialState, AgentCredentialFailed>;
  readonly openTerminal: (
    action: "login" | "logout",
    size: { readonly cols: number; readonly rows: number },
  ) => Effect.Effect<TerminalInfo, AgentCredentialFailed | TerminalUnavailable>;
  /** The env every agent turn on this host gets from the stored key; empty unless `api-key`. Never fails. */
  readonly turnEnv: Effect.Effect<Readonly<Record<string, string>>>;
  /** What the Machines list shows (`HostHealth.agentAuth`). Never fails. */
  readonly summary: Effect.Effect<AgentAuthSummary | undefined>;
}

interface Row {
  readonly method: AgentAuthMethod | null;
  readonly provider: ApiKeyProvider | null;
  readonly sealed: string | null;
  readonly detailsJson: string;
  readonly lastTestJson: string | null;
}

const EMPTY: Row = { method: null, provider: null, sealed: null, detailsJson: "{}", lastTestJson: null };

const failed = (reason: AgentCredentialFailed["reason"], detail?: string) =>
  new AgentCredentialFailed(detail === undefined ? { reason } : { reason, detail });

const parseJson = <A>(raw: string | null, fallback: A): A => {
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as A;
  } catch {
    return fallback;
  }
};

export const VERTEX_KEY_FILE = "agent-credential/vertex-service-account.json";

export const makeAgentCredentialsService = (config: AgentCredentialsConfig): AgentCredentialsService => {
  const now = config.now ?? Date.now;
  const vertexFile = join(config.dataDir, VERTEX_KEY_FILE);
  const subscriptionAllowed = () => !config.managed || config.subscriptionSwitch();
  const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideService(effect, SqlClient.SqlClient, config.sql);
  const db =
    (call: string) =>
    <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, AgentCredentialFailed> =>
      effect.pipe(
        Effect.catchDefect((defect) => Effect.fail(defect)),
        Effect.catch((error) =>
          error instanceof AgentCredentialFailed ? Effect.fail(error) : log(`${call} failed (db)`).pipe(Effect.andThen(Effect.fail(failed("db")))),
        ),
      );

  const read = withSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<Row>`SELECT method, provider, sealed, details_json AS "detailsJson", last_test_json AS "lastTestJson"
        FROM agent_credential WHERE id = 1`;
      return rows[0] ?? EMPTY;
    }),
  );

  const write = (row: Row) =>
    withSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO agent_credential (id, method, provider, sealed, details_json, last_test_json, updated_at)
          VALUES (1, ${row.method}, ${row.provider}, ${row.sealed}, ${row.detailsJson}, ${row.lastTestJson}, ${now()})
          ON CONFLICT (id) DO UPDATE SET method = excluded.method, provider = excluded.provider, sealed = excluded.sealed,
            details_json = excluded.details_json, last_test_json = excluded.last_test_json, updated_at = excluded.updated_at`;
      }),
    );

  /** The stored key's fields, or `null` (none, no data key, or it does not open: logged, never shown). */
  const openKey = (row: Row): KeyFields | null => {
    if (row.sealed === null || config.sealer === undefined) return null;
    try {
      return JSON.parse(Buffer.from(config.sealer.open(row.sealed)).toString("utf8")) as KeyFields;
    } catch {
      console.error("[agent-credential] the stored key does not open");
      return null;
    }
  };

  const keyProvider = (row: Row): ApiKeyProvider | null => (row.sealed === null ? null : row.provider);

  const summaryOf = (row: Row, status: AccountStatus): AgentAuthSummary =>
    summarize({
      method: row.method,
      provider: keyProvider(row),
      lastTest: parseJson<AgentKeyTest | null>(row.lastTestJson, null),
      managed: config.managed,
      subscriptionAllowed: subscriptionAllowed(),
      subscriptionStatus: status,
    });

  const stateOf = (row: Row) =>
    Effect.map(config.subscriptionStatus(), (status): AgentCredentialState => ({
      method: row.method,
      provider: keyProvider(row),
      details: row.sealed === null ? {} : parseJson<Record<string, string>>(row.detailsJson, {}),
      lastTest: parseJson<AgentKeyTest | null>(row.lastTestJson, null),
      managed: config.managed,
      subscriptionAllowed: subscriptionAllowed(),
      subscriptionStatus: status,
      canStoreKey: config.sealer !== undefined,
      summary: summaryOf(row, status),
    }));

  const removeVertexFile = () => {
    try {
      rmSync(vertexFile, { force: true });
    } catch {
      // Best effort: a stale file names a key the owner replaced; the next write overwrites it.
    }
  };

  /**
   * Vertex needs its service account as a file: written once, atomically (a temp file renamed over
   * it), when the key is set or when it is found missing, so a turn starting while another writes it
   * never reads half a file. Under the data dir (no sandboxed command reads it), mode 0600. `false`
   * when it could not be written (the turn then runs without it and fails to authenticate).
   */
  const writeVertexFile = (json: string): boolean => {
    try {
      const dir = join(config.dataDir, "agent-credential");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temp = join(dir, `.vertex-${randomBytes(6).toString("hex")}.tmp`);
      writeFileSync(temp, json, { mode: 0o600 });
      renameSync(temp, vertexFile);
      return true;
    } catch {
      console.error("[agent-credential] the Vertex key file could not be written");
      return false;
    }
  };

  const get = read.pipe(Effect.flatMap(stateOf), db("GetAgentCredential"));

  const setKey = (provider: ApiKeyProvider, fields: KeyFields) =>
    Effect.gen(function* () {
      const sealer = config.sealer;
      if (sealer === undefined) return yield* failed("unavailable");
      const bad = invalidField(provider, fields);
      if (bad !== null) return yield* failed("invalid", bad);
      const stored = normalizedFields(provider, fields);
      const sealed = sealer.seal(new Uint8Array(Buffer.from(JSON.stringify(stored), "utf8")));
      removeVertexFile();
      if (provider === "vertex" && stored.serviceAccountJson !== undefined) writeVertexFile(stored.serviceAccountJson);
      const row: Row = { method: "api-key", provider, sealed, detailsJson: JSON.stringify(detailsOf(provider, stored)), lastTestJson: null };
      yield* write(row);
      yield* log(`key set (${provider})`);
      return yield* stateOf(row);
    }).pipe(db("SetAgentApiKey"));

  const clearKey = Effect.gen(function* () {
    const current = yield* read;
    removeVertexFile();
    const row: Row = { ...EMPTY, method: current.method === "api-key" ? null : current.method };
    yield* write(row);
    yield* log("key cleared");
    return yield* stateOf(row);
  }).pipe(db("ClearAgentApiKey"));

  const setMethod = (method: AgentAuthMethod) =>
    Effect.gen(function* () {
      if (method === "subscription" && !subscriptionAllowed()) return yield* failed("not-allowed");
      const current = yield* read;
      if (method === "api-key" && current.sealed === null) return yield* failed("no-key");
      const row: Row = { ...current, method };
      yield* write(row);
      // The key stays sealed in the table; its plain Vertex file only exists while it is in use.
      if (method !== "api-key") removeVertexFile();
      yield* log(`method ${method}`);
      return yield* stateOf(row);
    }).pipe(db("SetAgentAuthMethod"));

  const test = Effect.gen(function* () {
    const current = yield* read;
    const fields = openKey(current);
    if (fields === null || current.provider === null) return yield* failed("no-key");
    const provider = current.provider;
    const result = yield* Effect.promise(() =>
      config.tester(provider, fields).catch(() => ({ ok: false, message: "The check could not run" })),
    );
    const lastTest: AgentKeyTest = { ok: result.ok, message: result.message, at: now() };
    // Only the result, and only onto the very key that was tested: a Remove or a new key saved while
    // the check was out (another window) stays as it is, never overwritten by this stale row.
    const tested = current.sealed;
    yield* withSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE agent_credential SET last_test_json = ${JSON.stringify(lastTest)}, updated_at = ${now()}
          WHERE id = 1 AND sealed = ${tested}`;
      }),
    );
    yield* log(`key tested (${provider}): ${result.ok ? "ok" : "refused"}`);
    return yield* read.pipe(Effect.flatMap(stateOf));
  }).pipe(db("TestAgentApiKey"));

  const checkSignIn = Effect.gen(function* () {
    yield* config.checkSubscription();
    return yield* get;
  }).pipe(db("CheckAgentSignIn"));

  const openTerminal = (action: "login" | "logout", size: { readonly cols: number; readonly rows: number }) =>
    subscriptionAllowed() ? config.openSignInTerminal(action, size) : Effect.fail(failed("not-allowed"));

  const turnEnv = read.pipe(
    Effect.map((row): Readonly<Record<string, string>> => {
      if (row.method !== "api-key" || row.provider === null) return {};
      const fields = openKey(row);
      if (fields === null) return {};
      let keyFile: string | null = null;
      if (row.provider === "vertex" && fields.serviceAccountJson !== undefined) {
        // Written at Set; rewritten only when missing (a restored data dir, a method switched back).
        if (existsSync(vertexFile) || writeVertexFile(fields.serviceAccountJson)) keyFile = vertexFile;
      }
      return turnEnvOf(row.provider, fields, keyFile);
    }),
    Effect.orElseSucceed(() => ({})),
  );

  const summary = read.pipe(
    Effect.flatMap((row) => Effect.map(config.subscriptionStatus(), (status) => summaryOf(row, status))),
    Effect.map((s): AgentAuthSummary | undefined => s),
    Effect.orElseSucceed(() => undefined),
  );

  return { get, setKey, clearKey, setMethod, test, checkSignIn, openTerminal, turnEnv, summary };
};

/**
 * The Test: an Anthropic key against the Models API (no tokens spent). Bedrock and Vertex are
 * checked for completeness here; their provider checks them on the first agent turn.
 */
export const makeKeyTester =
  (opts: { readonly anthropicUrl: string; readonly fetch?: typeof fetch; readonly timeoutMs?: number }): KeyTester =>
  async (provider, fields) => {
    if (provider !== "anthropic")
      return {
        ok: true,
        message: `Saved. ${provider === "bedrock" ? "Amazon Bedrock" : "Google Vertex AI"} checks these credentials on the first agent turn.`,
      };
    const doFetch = opts.fetch ?? fetch;
    try {
      const response = await doFetch(`${opts.anthropicUrl.replace(/\/$/, "")}/v1/models?limit=1`, {
        method: "GET",
        headers: { "x-api-key": fields.apiKey ?? "", "anthropic-version": "2023-06-01" },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      });
      if (response.ok) return { ok: true, message: "The key works" };
      if (response.status === 401 || response.status === 403) return { ok: false, message: `Anthropic refused the key (${response.status})` };
      return { ok: false, message: `Anthropic answered ${response.status}` };
    } catch {
      return { ok: false, message: "Could not reach Anthropic" };
    }
  };

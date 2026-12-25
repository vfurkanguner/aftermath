import { createHash, createHmac, createSign, randomBytes } from "node:crypto";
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
import { detailsOf, invalidField, type KeyFields, normalizedFields, serviceAccountOf, SETTINGS_PLACE, summarize, turnEnvOf } from "./credential.js";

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
  /** An added Claude account's own sign-in, kept in its `account_api_keys` row; left out, the host's (the default account). */
  readonly accountId?: string;
  /** After a change: whether turns on this account now run on a stored key. */
  readonly onKeyInUse?: (inUse: boolean) => Effect.Effect<void>;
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
  /**
   * Why a default-account turn may not run (`null`: it may): on a managed host with Claude sign-in
   * off, a turn with no API key would run on the owner's subscription. Never fails.
   */
  readonly turnHold: Effect.Effect<string | null>;
  /** Whether turns run on the stored key. Never fails. */
  readonly keyInUse: Effect.Effect<boolean>;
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

export const SUBSCRIPTION_HELD_MESSAGE = `Claude sign-in is not offered on this managed host: add an API key in ${SETTINGS_PLACE}`;

export const VERTEX_KEY_FILE = "agent-credential/vertex-service-account.json";
/** The Vertex file of one account under the data dir (an account id is Aftermath's own, a safe name). */
export const vertexKeyFileOf = (accountId?: string): string =>
  accountId === undefined ? VERTEX_KEY_FILE : `agent-credential/vertex-${accountId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`;

export const makeAgentCredentialsService = (config: AgentCredentialsConfig): AgentCredentialsService => {
  const now = config.now ?? Date.now;
  const vertexFile = join(config.dataDir, vertexKeyFileOf(config.accountId));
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

  const { accountId } = config;
  /** An account's row: the whole of it sealed (provider, fields and last test), as its table holds one text. */
  const openRow = (sealed: string | undefined): Row => {
    if (sealed === undefined || config.sealer === undefined) return EMPTY;
    try {
      return { ...EMPTY, ...(JSON.parse(Buffer.from(config.sealer.open(sealed)).toString("utf8")) as Partial<Row>) };
    } catch {
      console.error("[agent-credential] an account's stored key does not open");
      return EMPTY;
    }
  };

  const readAccount = (id: string) =>
    withSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ sealed: string }>`SELECT sealed FROM account_api_keys WHERE account_id = ${id}`;
        return openRow(rows[0]?.sealed);
      }),
    );

  const writeAccount = (id: string, row: Row) =>
    withSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // No key: no row. The account is then on the CLI's own login.
        if (row.sealed === null || config.sealer === undefined) return yield* sql`DELETE FROM account_api_keys WHERE account_id = ${id}`;
        const sealed = config.sealer.seal(new Uint8Array(Buffer.from(JSON.stringify(row), "utf8")));
        yield* sql`INSERT INTO account_api_keys (account_id, sealed, updated_at) VALUES (${id}, ${sealed}, ${new Date(now()).toISOString()})
          ON CONFLICT (account_id) DO UPDATE SET sealed = excluded.sealed, updated_at = excluded.updated_at`;
      }),
    ).pipe(Effect.asVoid);

  const readHost = withSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<Row>`SELECT method, provider, sealed, details_json AS "detailsJson", last_test_json AS "lastTestJson"
        FROM agent_credential WHERE id = 1`;
      return rows[0] ?? EMPTY;
    }),
  );

  const read = accountId === undefined ? readHost : readAccount(accountId);

  const inUse = (row: Row): boolean => row.method === "api-key" && row.sealed !== null;
  const write = (row: Row) =>
    (accountId === undefined ? writeHost(row) : writeAccount(accountId, row)).pipe(
      Effect.andThen(Effect.suspend(() => config.onKeyInUse?.(inUse(row)) ?? Effect.void)),
    );

  const writeHost = (row: Row) =>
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
    yield* accountId !== undefined
      ? readAccount(accountId).pipe(
          Effect.flatMap((row) => (row.sealed === tested ? writeAccount(accountId, { ...row, lastTestJson: JSON.stringify(lastTest) }) : Effect.void)),
        )
      : withSql(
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

  const envOf = (row: Row): Readonly<Record<string, string>> => {
    if (row.method !== "api-key" || row.provider === null) return {};
    const fields = openKey(row);
    if (fields === null) return {};
    let keyFile: string | null = null;
    if (row.provider === "vertex" && fields.serviceAccountJson !== undefined) {
      // Written at Set; rewritten only when missing (a restored data dir, a method switched back).
      if (existsSync(vertexFile) || writeVertexFile(fields.serviceAccountJson)) keyFile = vertexFile;
    }
    return turnEnvOf(row.provider, fields, keyFile);
  };

  const turnEnv = read.pipe(Effect.map(envOf), Effect.orElseSucceed(() => ({})));

  /*
   * A turn with no key in its env runs on the CLI's own login, the owner's Claude subscription. On a
   * managed host with the switch off that is not offered: the turn is held with the fix, whatever
   * method was chosen while the switch was on (a login made then stays in the CLI). A table that
   * cannot be read holds it too there (no key could be given).
   */
  const turnHold = Effect.suspend(() => {
    if (subscriptionAllowed()) return Effect.succeed(null);
    return read.pipe(
      Effect.map((row) => (Object.keys(envOf(row)).length === 0 ? SUBSCRIPTION_HELD_MESSAGE : null)),
      Effect.orElseSucceed(() => SUBSCRIPTION_HELD_MESSAGE),
    );
  });

  const keyInUse = read.pipe(Effect.map(inUse), Effect.orElseSucceed(() => false));

  const summary = read.pipe(
    Effect.flatMap((row) => Effect.map(config.subscriptionStatus(), (status) => summaryOf(row, status))),
    Effect.map((s): AgentAuthSummary | undefined => s),
    Effect.orElseSucceed(() => undefined),
  );

  return { get, setKey, clearKey, setMethod, test, checkSignIn, openTerminal, turnEnv, turnHold, keyInUse, summary };
};

export interface KeyTesterOptions {
  readonly anthropicUrl: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /** AWS STS, for a region (tests point it elsewhere). */
  readonly stsUrl?: (region: string) => string;
  /** Google's OAuth token endpoint (tests point it elsewhere). */
  readonly googleTokenUrl?: string;
  readonly now?: () => number;
}

/**
 * The Test, each a cheap call that spends no tokens:
 * - Anthropic: the key against the Models API.
 * - Bedrock: the access key against AWS STS `GetCallerIdentity` (SigV4-signed; needs no IAM
 *   permission). It proves the keys, not the account's Bedrock model access.
 * - Vertex: the service account's signed assertion exchanged for a token at Google's OAuth endpoint
 *   (always Google's, never the file's `token_uri`). It proves the account, not its Vertex access.
 */
export const makeKeyTester =
  (opts: KeyTesterOptions): KeyTester =>
  async (provider, fields) => {
    if (provider === "bedrock") return testBedrock(opts, fields);
    if (provider === "vertex") return testVertex(opts, fields);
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

type TestResult = { readonly ok: boolean; readonly message: string };

const sha256Hex = (data: string) => createHash("sha256").update(data, "utf8").digest("hex");
const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data, "utf8").digest();
const base64Url = (data: Buffer | string) => Buffer.from(data).toString("base64url");

/** An AWS region as a host label takes it (`us-east-1`): nothing else goes into the STS host name. */
const AWS_REGION = /^[a-z]{2}(-[a-z0-9]+)+-\d+$/;

/** `GetCallerIdentity` signed with SigV4 (only the headers it needs), as AWS documents it. */
export const signedStsRequest = (
  url: string,
  region: string,
  keys: { readonly accessKeyId: string; readonly secretAccessKey: string; readonly sessionToken?: string | undefined },
  at: Date,
): { readonly url: string; readonly init: RequestInit } => {
  const body = "Action=GetCallerIdentity&Version=2011-06-15";
  const amzDate = at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const host = new URL(url).host;
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded; charset=utf-8",
    host,
    "x-amz-date": amzDate,
    ...(keys.sessionToken === undefined ? {} : { "x-amz-security-token": keys.sessionToken }),
  };
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(";");
  const canonical = ["POST", "/", "", ...names.map((n) => `${n}:${headers[n]}`), "", signedHeaders, sha256Hex(body)].join("\n");
  const scope = `${day}/${region}/sts/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonical)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${keys.secretAccessKey}`, day), region), "sts"), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(toSign, "utf8").digest("hex");
  const { host: _host, ...sent } = headers;
  return {
    url,
    init: {
      method: "POST",
      headers: {
        ...sent,
        authorization: `AWS4-HMAC-SHA256 Credential=${keys.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      },
      body,
    },
  };
};

const testBedrock = async (opts: KeyTesterOptions, fields: KeyFields): Promise<TestResult> => {
  const region = fields.region ?? "";
  if (!AWS_REGION.test(region)) return { ok: false, message: "The AWS region is not a region name (like us-east-1)" };
  if (fields.accessKeyId === undefined || fields.secretAccessKey === undefined) return { ok: false, message: "The AWS access key is missing" };
  const url = (opts.stsUrl ?? ((r: string) => `https://sts.${r}.amazonaws.com${r.startsWith("cn-") ? ".cn" : ""}/`))(region);
  const request = signedStsRequest(
    url,
    region,
    { accessKeyId: fields.accessKeyId, secretAccessKey: fields.secretAccessKey, sessionToken: fields.sessionToken },
    new Date((opts.now ?? Date.now)()),
  );
  try {
    const response = await (opts.fetch ?? fetch)(request.url, { ...request.init, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
    if (response.ok) return { ok: true, message: "AWS accepted the keys. Bedrock model access is checked on the first agent turn." };
    if (response.status === 400 || response.status === 401 || response.status === 403)
      return { ok: false, message: `AWS refused the keys (${response.status})` };
    return { ok: false, message: `AWS answered ${response.status}` };
  } catch {
    return { ok: false, message: "Could not reach AWS" };
  }
};

/** The service account's signed assertion (RS256) for a cloud-platform token, or `null` when its key does not sign. */
export const vertexAssertion = (serviceAccountJson: string, audience: string, nowMs: number): string | null => {
  const account = serviceAccountOf(serviceAccountJson);
  if (account === null) return null;
  const iat = Math.floor(nowMs / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64Url(
    JSON.stringify({ iss: account.client_email, scope: "https://www.googleapis.com/auth/cloud-platform", aud: audience, iat, exp: iat + 300 }),
  );
  try {
    const signature = createSign("RSA-SHA256").update(`${header}.${claims}`).sign(account.private_key as string);
    return `${header}.${claims}.${base64Url(signature)}`;
  } catch {
    return null;
  }
};

const testVertex = async (opts: KeyTesterOptions, fields: KeyFields): Promise<TestResult> => {
  const url = opts.googleTokenUrl ?? "https://oauth2.googleapis.com/token";
  const assertion = vertexAssertion(fields.serviceAccountJson ?? "", url, (opts.now ?? Date.now)());
  if (assertion === null) return { ok: false, message: "The service account's private key does not sign" };
  try {
    const response = await (opts.fetch ?? fetch)(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
    if (response.ok) return { ok: true, message: "Google accepted the service account. Vertex AI access is checked on the first agent turn." };
    if (response.status === 400 || response.status === 401 || response.status === 403)
      return { ok: false, message: `Google refused the service account (${response.status})` };
    return { ok: false, message: `Google answered ${response.status}` };
  } catch {
    return { ok: false, message: "Could not reach Google" };
  }
};

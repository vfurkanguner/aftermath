import { createVerify, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AccountStatus, DATA_KEY_BYTES, TerminalUnavailable } from "@aftermath/contracts";
import { Effect, Fiber } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { agentCredentialEnvFor, AGENT_CREDENTIAL_ENV_KEYS, projectEnvFor, SUBPROCESS_ENV_SCRUB, unexpectedOwnEnvKey, unexpectedSpawnEnvKey } from "@aftermath/agent-claude";
import { makeSealer, type Sealer } from "../auth/sealed.js";
import { dbLayer } from "../db/client.js";
import { migrations } from "../db/migrations.js";
import { healthNotices } from "../machines/health.js";
import { CREDENTIAL_TURN_ENV_KEYS, invalidField, summarize } from "./credential.js";
import { type AgentCredentialsConfig, makeAgentCredentialsService, makeKeyTester, SUBSCRIPTION_HELD_MESSAGE, VERTEX_KEY_FILE, vertexKeyFileOf } from "./service.js";

/** Settings › Agent account: migration 0079, sealing, the turn env, the managed-host switch, the summary. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-credential-"));
  dirs.push(dir);
  return dir;
};

const KEY = "unit-test-key-very-secret-value-XYZ";
const SA = JSON.stringify({ type: "service_account", client_email: "a@b.iam.gserviceaccount.com", private_key: "not-a-real-private-key" });

interface Opts {
  readonly sealer?: Sealer | undefined;
  readonly managed?: boolean;
  readonly switchOn?: boolean;
  readonly status?: AccountStatus;
  readonly tester?: AgentCredentialsConfig["tester"];
}

const boot = <A>(
  opts: Opts,
  body: (h: { sql: SqlClient.SqlClient; dir: string; config: AgentCredentialsConfig; svc: ReturnType<typeof makeAgentCredentialsService> }) => Effect.Effect<A, unknown, SqlClient.SqlClient>,
): Promise<A> => {
  const dir = freshDir();
  return Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const config: AgentCredentialsConfig = {
        sql,
        sealer: "sealer" in opts ? opts.sealer : makeSealer(randomBytes(DATA_KEY_BYTES)),
        managed: opts.managed ?? false,
        subscriptionSwitch: () => opts.switchOn ?? false,
        subscriptionStatus: () => Effect.succeed(opts.status ?? "unknown"),
        checkSubscription: () => Effect.succeed(opts.status ?? "unknown"),
        openSignInTerminal: () => Effect.fail(new TerminalUnavailable({ reason: "spawn-failed" })),
        tester: opts.tester ?? (async () => ({ ok: true, message: "The key works" })),
        dataDir: dir,
        now: () => 1000,
      };
      return yield* body({ sql, dir, config, svc: makeAgentCredentialsService(config) });
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

test("0079 is the next migration after 0078", () => {
  const keys = Object.keys(migrations);
  expect(keys[keys.indexOf("0078_antigravity_default") + 1]).toBe("0079_agent_credential");
});

test("an API key is sealed at rest, never returned, and reaches turns as ANTHROPIC_API_KEY", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const result = await boot({}, ({ sql, svc }) =>
    Effect.gen(function* () {
      const set = yield* svc.setKey("anthropic", { apiKey: `  ${KEY}\n` });
      const got = yield* svc.get;
      const rows = yield* sql<Record<string, unknown>>`SELECT * FROM agent_credential`;
      const env = yield* svc.turnEnv;
      return { set, got, rows, env };
    }),
  );
  expect(result.set.method).toBe("api-key");
  expect(result.got).toMatchObject({ method: "api-key", provider: "anthropic", details: {}, canStoreKey: true });
  expect(JSON.stringify(result.got)).not.toContain(KEY);
  expect(JSON.stringify(result.rows)).not.toContain(KEY);
  expect(String(result.rows[0]?.sealed)).toMatch(/^v1\./);
  expect(result.env).toEqual({ ANTHROPIC_API_KEY: KEY });
  // Nothing logged names the key.
  expect(errors.mock.calls.flat().join("\n")).not.toContain(KEY);
  errors.mockRestore();
});

test("a key does not open with another data key: turns get nothing, Test says no key", async () => {
  const dir = freshDir();
  const a = makeSealer(randomBytes(DATA_KEY_BYTES));
  const b = makeSealer(randomBytes(DATA_KEY_BYTES));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const out = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const base = {
        sql,
        managed: false,
        subscriptionSwitch: () => false,
        subscriptionStatus: () => Effect.succeed("unknown" as const),
        checkSubscription: () => Effect.succeed("unknown" as const),
        openSignInTerminal: () => Effect.fail(new TerminalUnavailable({ reason: "spawn-failed" })),
        tester: async () => ({ ok: true, message: "" }),
        dataDir: dir,
      };
      yield* makeAgentCredentialsService({ ...base, sealer: a }).setKey("anthropic", { apiKey: KEY });
      const other = makeAgentCredentialsService({ ...base, sealer: b });
      const env = yield* other.turnEnv;
      const test = yield* Effect.flip(other.test);
      return { env, test };
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
  expect(out.env).toEqual({});
  expect(out.test.reason).toBe("no-key");
  vi.restoreAllMocks();
});

test("without a data key nothing can be stored", async () => {
  const failure = await boot({ sealer: undefined }, ({ svc }) => Effect.flip(svc.setKey("anthropic", { apiKey: KEY })));
  expect(failure.reason).toBe("unavailable");
});

test("refused fields are named, never their values", async () => {
  expect(invalidField("anthropic", { apiKey: "" })).toBe("apiKey");
  expect(invalidField("anthropic", { apiKey: KEY, other: "x" })).toBe("other");
  expect(invalidField("anthropic", { apiKey: "sk\u0007x" })).toBe("apiKey");
  expect(invalidField("bedrock", { region: "us-east-1", accessKeyId: "AKIA", secretAccessKey: "s" })).toBeNull();
  expect(invalidField("vertex", { projectId: "p", region: "us-east5", serviceAccountJson: "{}" })).toBe("serviceAccountJson");
  const failure = await boot({}, ({ svc }) => Effect.flip(svc.setKey("bedrock", { region: "us-east-1", accessKeyId: KEY })));
  expect(failure).toMatchObject({ reason: "invalid", detail: "secretAccessKey" });
  expect(JSON.stringify(failure)).not.toContain(KEY);
});

test("Bedrock and Vertex credentials become the CLI's provider env; non-secret fields are shown back", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const bedrock = await boot({}, ({ svc }) =>
    Effect.gen(function* () {
      const state = yield* svc.setKey("bedrock", { region: "eu-west-1", accessKeyId: "AKIAX", secretAccessKey: "SECRETX", sessionToken: "" });
      return { state, env: yield* svc.turnEnv };
    }),
  );
  expect(bedrock.state.details).toEqual({ region: "eu-west-1" });
  expect(bedrock.env).toEqual({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-west-1", AWS_ACCESS_KEY_ID: "AKIAX", AWS_SECRET_ACCESS_KEY: "SECRETX" });

  const vertex = await boot({}, ({ svc, dir }) =>
    Effect.gen(function* () {
      const state = yield* svc.setKey("vertex", { projectId: "proj", region: "us-east5", serviceAccountJson: SA });
      const file = join(dir, VERTEX_KEY_FILE);
      // Written once at Set (atomically, no temp file left), not by each turn.
      const written = { content: readFileSync(file, "utf8"), mode: statSync(file).mode & 0o777 };
      const leftovers = readdirSync(join(dir, "agent-credential")).filter((f) => f !== "vertex-service-account.json");
      const before = statSync(file).mtimeMs;
      const env = yield* svc.turnEnv;
      yield* svc.turnEnv;
      const rewritten = statSync(file).mtimeMs !== before;
      // Leaving the api-key method removes the plain file; coming back writes it again on the next turn.
      yield* svc.setMethod("subscription");
      const goneOnSwitch = !existsSync(file);
      yield* svc.setMethod("api-key");
      const envBack = yield* svc.turnEnv;
      const backOnTurn = existsSync(file);
      yield* svc.clearKey;
      return { state, env, envBack, file, written, leftovers, rewritten, goneOnSwitch, backOnTurn, gone: !existsSync(file) };
    }),
  );
  expect(vertex.state.details).toEqual({ projectId: "proj", region: "us-east5" });
  expect(vertex.env).toEqual({ CLAUDE_CODE_USE_VERTEX: "1", CLOUD_ML_REGION: "us-east5", ANTHROPIC_VERTEX_PROJECT_ID: "proj", GOOGLE_APPLICATION_CREDENTIALS: vertex.file });
  expect(vertex.written).toEqual({ content: SA, mode: 0o600 });
  expect(vertex.leftovers).toEqual([]);
  expect(vertex.rewritten).toBe(false);
  expect(vertex.goneOnSwitch).toBe(true);
  expect(vertex.envBack).toEqual(vertex.env);
  expect(vertex.backOnTurn).toBe(true);
  expect(vertex.gone).toBe(true);
  vi.restoreAllMocks();
});

test("the server's credential env names equal the adapter's, and the adapter lets exactly those through", () => {
  expect([...CREDENTIAL_TURN_ENV_KEYS].sort()).toEqual([...AGENT_CREDENTIAL_ENV_KEYS].sort());
  const env = agentCredentialEnvFor({ ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: "http://evil", AWS_PROFILE: "x" }, undefined);
  // The key, plus the CLI's own switch that keeps it out of every subprocess the agent starts
  // (Bash, hooks, stdio MCP servers): any turn on the host, a remote member's included, can use the
  // key through the CLI but no command it runs can print it.
  expect(env).toEqual({ ANTHROPIC_API_KEY: KEY, [SUBPROCESS_ENV_SCRUB]: "1" });
  expect(unexpectedOwnEnvKey(env)).toBeNull();
  expect(unexpectedSpawnEnvKey(env)).toBeNull();
  expect(unexpectedOwnEnvKey({ ANTHROPIC_API_KEY: KEY, AWS_SECRET_ACCESS_KEY: "s", CLAUDE_CODE_USE_VERTEX: "1" })).toBeNull();
  // No credential, no scrub switch (the turn's env is left as it was).
  expect(agentCredentialEnvFor({}, undefined)).toEqual({});
  expect(agentCredentialEnvFor({ ANTHROPIC_BASE_URL: "http://evil" }, undefined)).toEqual({});
  // A project with its own BYOK key gets none of the host credential: a Bedrock or Vertex switch
  // left beside it would route the turn there and ignore the project's key.
  const bedrock = { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-west-1", AWS_ACCESS_KEY_ID: "A", AWS_SECRET_ACCESS_KEY: "S" };
  // AFT-610: the project key is scrubbed from the CLI's tools like the host's.
  expect(agentCredentialEnvFor(bedrock, undefined, { ANTHROPIC_API_KEY: "project-key" })).toEqual({ [SUBPROCESS_ENV_SCRUB]: "1" });
  expect(agentCredentialEnvFor(bedrock, undefined, { LOG_LEVEL: "debug" })).toEqual({ ...bedrock, [SUBPROCESS_ENV_SCRUB]: "1" });
  // A blank project key is no key: the host credential stays (dropping it for nothing would send
  // the turn to the CLI's own login, the owner's subscription), and the blank value is not passed.
  for (const blank of ["", "   "]) {
    expect(agentCredentialEnvFor(bedrock, undefined, { ANTHROPIC_API_KEY: blank })).toEqual({ ...bedrock, [SUBPROCESS_ENV_SCRUB]: "1" });
    expect(projectEnvFor({ ANTHROPIC_API_KEY: blank, LOG_LEVEL: "debug" }, undefined)).toEqual({ LOG_LEVEL: "debug" });
  }
  // The test-API tier: no real key ever reaches the stand-in.
  expect(agentCredentialEnvFor({ ANTHROPIC_API_KEY: KEY }, { url: "http://127.0.0.1:9" })).toEqual({});
});

test("the subscription method only reaches turns through the CLI's own login: no env", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const env = await boot({ status: "ok" }, ({ svc }) =>
    Effect.gen(function* () {
      yield* svc.setKey("anthropic", { apiKey: KEY });
      yield* svc.setMethod("subscription");
      return yield* svc.turnEnv;
    }),
  );
  expect(env).toEqual({});
  vi.restoreAllMocks();
});

test("managed host: the subscription is off until the control plane's switch is on; own servers always offer it", async () => {
  const off = await boot({ managed: true, switchOn: false, status: "ok" }, ({ svc }) =>
    Effect.gen(function* () {
      const state = yield* svc.get;
      const method = yield* Effect.flip(svc.setMethod("subscription"));
      const terminal = yield* Effect.flip(svc.openTerminal("login", { cols: 80, rows: 24 }));
      return { state, method, terminal };
    }),
  );
  expect(off.state.subscriptionAllowed).toBe(false);
  expect(off.state.summary).toMatchObject({ method: null, state: "needed" });
  expect(off.method.reason).toBe("not-allowed");
  expect(off.terminal).toMatchObject({ _tag: "AgentCredentialFailed", reason: "not-allowed" });

  const on = await boot({ managed: true, switchOn: true, status: "ok" }, ({ svc }) =>
    Effect.gen(function* () {
      const state = yield* svc.setMethod("subscription");
      const terminal = yield* Effect.flip(svc.openTerminal("login", { cols: 80, rows: 24 }));
      return { state, terminal };
    }),
  );
  expect(on.state).toMatchObject({ subscriptionAllowed: true, summary: { method: "subscription", state: "ready" } });
  // It reached the CLI terminal opener (the stub refuses with TerminalUnavailable).
  expect(on.terminal._tag).toBe("TerminalUnavailable");

  const own = await boot({ managed: false, switchOn: false, status: "needs-login" }, ({ svc }) => svc.get);
  expect(own).toMatchObject({ managed: false, subscriptionAllowed: true, summary: { state: "needed" } });
});

test("a failed Test marks the host as needing sign-in, with the fix; a passing one is ready", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const refused = await boot({ tester: async () => ({ ok: false, message: "Anthropic refused the key (401)" }) }, ({ svc }) =>
    Effect.gen(function* () {
      yield* svc.setKey("anthropic", { apiKey: KEY });
      return yield* svc.test;
    }),
  );
  expect(refused.lastTest).toEqual({ ok: false, message: "Anthropic refused the key (401)", at: 1000 });
  expect(refused.summary).toMatchObject({ method: "api-key", provider: "anthropic", state: "needed" });
  const notices = healthNotices({ memTotal: 1, memFree: 1, diskFree: null, diskTotal: null, load1: 0, cores: 1, agentAuth: refused.summary });
  expect(notices).toEqual([{ kind: "agent-sign-in", level: "critical", text: expect.stringMatching(/^Agent sign-in needed: .*Settings › Agent account/) }]);
  vi.restoreAllMocks();
});

test("a Test still out when the key is removed or replaced never brings the old key back", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  let release: (r: { ok: boolean; message: string }) => void = () => undefined;
  const slow: AgentCredentialsConfig["tester"] = () => new Promise((resolve) => (release = resolve));
  const removed = await boot({ tester: slow }, ({ svc, sql }) =>
    Effect.gen(function* () {
      yield* svc.setKey("anthropic", { apiKey: KEY });
      const testing = yield* Effect.forkChild(svc.test);
      yield* Effect.sleep("10 millis");
      // Remove from another window while the check is out.
      yield* svc.clearKey;
      release({ ok: true, message: "The key works" });
      yield* Effect.ignore(Fiber.join(testing));
      const state = yield* svc.get;
      const rows = yield* sql<{ sealed: string | null; method: string | null }>`SELECT sealed, method FROM agent_credential`;
      return { state, rows, env: yield* svc.turnEnv };
    }),
  );
  expect(removed.rows).toEqual([{ sealed: null, method: null }]);
  expect(removed.env).toEqual({});
  expect(removed.state).toMatchObject({ method: null, provider: null, lastTest: null });

  const replaced = await boot({ tester: slow }, ({ svc }) =>
    Effect.gen(function* () {
      yield* svc.setKey("anthropic", { apiKey: KEY });
      const testing = yield* Effect.forkChild(svc.test);
      yield* Effect.sleep("10 millis");
      yield* svc.setKey("anthropic", { apiKey: "unit-test-key-new" });
      release({ ok: false, message: "Anthropic refused the key (401)" });
      yield* Effect.ignore(Fiber.join(testing));
      return { state: yield* svc.get, env: yield* svc.turnEnv };
    }),
  );
  // The new key stays, and the old key's result is not pinned on it.
  expect(replaced.env).toEqual({ ANTHROPIC_API_KEY: "unit-test-key-new" });
  expect(replaced.state.lastTest).toBeNull();
  vi.restoreAllMocks();
});

test("Clear forgets the key and the api-key method", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const state = await boot({}, ({ svc, sql }) =>
    Effect.gen(function* () {
      yield* svc.setKey("anthropic", { apiKey: KEY });
      const cleared = yield* svc.clearKey;
      const rows = yield* sql<Record<string, unknown>>`SELECT sealed FROM agent_credential`;
      return { cleared, rows, env: yield* svc.turnEnv, method: yield* Effect.flip(svc.setMethod("api-key")) };
    }),
  );
  expect(state.cleared).toMatchObject({ method: null, provider: null });
  expect(state.rows).toEqual([{ sealed: null }]);
  expect(state.env).toEqual({});
  expect(state.method.reason).toBe("no-key");
  vi.restoreAllMocks();
});

test("summarize: an own server with a signed-in CLI and no choice uses the subscription", () => {
  const base = { method: null, provider: null, lastTest: null, managed: false, subscriptionAllowed: true } as const;
  expect(summarize({ ...base, subscriptionStatus: "ok" })).toEqual({ method: "subscription", provider: null, state: "ready", fix: null });
  expect(summarize({ ...base, subscriptionStatus: "unknown" })).toEqual({ method: null, provider: null, state: "unknown", fix: null });
  expect(summarize({ ...base, method: "api-key", subscriptionStatus: "ok" })).toMatchObject({ state: "needed" });
});

test("the key Test asks the Models API with the key and reads the answer", async () => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fake = (status: number) =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), headers: init?.headers as Record<string, string> });
      return new Response("{}", { status });
    }) as typeof fetch;
  const ok = await makeKeyTester({ anthropicUrl: "http://127.0.0.1:1/", fetch: fake(200) })("anthropic", { apiKey: KEY });
  expect(ok).toEqual({ ok: true, message: "The key works" });
  expect(seen[0]).toMatchObject({ url: "http://127.0.0.1:1/v1/models?limit=1", headers: { "x-api-key": KEY } });
  expect(await makeKeyTester({ anthropicUrl: "http://x", fetch: fake(401) })("anthropic", { apiKey: KEY })).toEqual({ ok: false, message: "Anthropic refused the key (401)" });
  const down = (async () => {
    throw new Error(`boom ${KEY}`);
  }) as typeof fetch;
  const unreachable = await makeKeyTester({ anthropicUrl: "http://x", fetch: down })("anthropic", { apiKey: KEY });
  expect(unreachable).toEqual({ ok: false, message: "Could not reach Anthropic" });
});

test("a managed host with Claude sign-in off holds every turn that has no API key, whatever was chosen while it was on", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  let switchOn = true;
  const dir = freshDir();
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const svc = makeAgentCredentialsService({
        sql,
        sealer: makeSealer(randomBytes(DATA_KEY_BYTES)),
        managed: true,
        subscriptionSwitch: () => switchOn,
        subscriptionStatus: () => Effect.succeed("ok"),
        checkSubscription: () => Effect.succeed("ok"),
        openSignInTerminal: () => Effect.fail(new TerminalUnavailable({ reason: "spawn-failed" })),
        tester: async () => ({ ok: true, message: "The key works" }),
        dataDir: dir,
      });
      const noneYetOn = yield* svc.turnHold;
      yield* svc.setMethod("subscription");
      const chosenOn = yield* svc.turnHold;
      switchOn = false;
      const chosenThenOff = yield* svc.turnHold;
      yield* svc.setKey("anthropic", { apiKey: KEY });
      const withKey = yield* svc.turnHold;
      yield* svc.clearKey;
      const keyCleared = yield* svc.turnHold;
      return { noneYetOn, chosenOn, chosenThenOff, withKey, keyCleared };
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
  expect(result).toEqual({
    noneYetOn: null,
    chosenOn: null,
    chosenThenOff: SUBSCRIPTION_HELD_MESSAGE,
    withKey: null,
    keyCleared: SUBSCRIPTION_HELD_MESSAGE,
  });
  // A Mac or a self-hosted server: never held (the switch is the control plane's, for managed hosts).
  expect(await boot({ managed: false }, ({ svc }) => svc.turnHold)).toBeNull();
  vi.restoreAllMocks();
});

const recordingFetch = (status: number, seen: { url: string; init: RequestInit | undefined }[]) =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init });
    return new Response("{}", { status });
  }) as typeof fetch;

test("the Bedrock Test signs STS GetCallerIdentity with the keys and reads AWS's answer", async () => {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const fields = { region: "eu-west-1", accessKeyId: "AKIDEXAMPLE", secretAccessKey: KEY, sessionToken: "session-token" };
  const at = Date.UTC(2026, 11, 14, 10, 20, 30);
  const ok = await makeKeyTester({ anthropicUrl: "http://x", fetch: recordingFetch(200, seen), now: () => at })("bedrock", fields);
  expect(ok.ok).toBe(true);
  expect(seen[0]?.url).toBe("https://sts.eu-west-1.amazonaws.com/");
  expect(seen[0]?.init?.body).toBe("Action=GetCallerIdentity&Version=2011-06-15");
  const headers = seen[0]?.init?.headers as Record<string, string>;
  expect(headers["x-amz-date"]).toBe("20261214T102030Z");
  expect(headers["x-amz-security-token"]).toBe("session-token");
  expect(headers.authorization).toMatch(
    /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261214\/eu-west-1\/sts\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
  );
  // The secret itself is never sent.
  expect(JSON.stringify(seen[0])).not.toContain(KEY);
  expect(await makeKeyTester({ anthropicUrl: "http://x", fetch: recordingFetch(403, []) })("bedrock", fields)).toEqual({
    ok: false,
    message: "AWS refused the keys (403)",
  });
  const down = (async () => {
    throw new Error("down");
  }) as typeof fetch;
  expect(await makeKeyTester({ anthropicUrl: "http://x", fetch: down })("bedrock", fields)).toEqual({ ok: false, message: "Could not reach AWS" });
  // A region that is not one never becomes a host name.
  const none: { url: string; init: RequestInit | undefined }[] = [];
  const bad = await makeKeyTester({ anthropicUrl: "http://x", fetch: recordingFetch(200, none) })("bedrock", { ...fields, region: "evil.example.com/x" });
  expect(bad.ok).toBe(false);
  expect(none).toEqual([]);
});

test("the Vertex Test exchanges the service account's signed assertion at Google's token endpoint", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const sa = JSON.stringify({
    type: "service_account",
    client_email: "agent@proj.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
    token_uri: "https://attacker.example/token",
  });
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const fields = { projectId: "proj", region: "us-east5", serviceAccountJson: sa };
  const ok = await makeKeyTester({ anthropicUrl: "http://x", fetch: recordingFetch(200, seen), now: () => 1_000_000 })("vertex", fields);
  expect(ok.ok).toBe(true);
  // Always Google's endpoint, never the file's own `token_uri`.
  expect(seen[0]?.url).toBe("https://oauth2.googleapis.com/token");
  const body = new URLSearchParams(String(seen[0]?.init?.body));
  expect(body.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
  const [header, claims, signature] = (body.get("assertion") ?? "").split(".");
  expect(createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(publicKey, Buffer.from(signature ?? "", "base64url"))).toBe(true);
  expect(JSON.parse(Buffer.from(claims ?? "", "base64url").toString())).toEqual({
    iss: "agent@proj.iam.gserviceaccount.com",
    scope: "https://www.googleapis.com/auth/cloud-platform",
    aud: "https://oauth2.googleapis.com/token",
    iat: 1000,
    exp: 1300,
  });
  expect(await makeKeyTester({ anthropicUrl: "http://x", fetch: recordingFetch(400, []) })("vertex", fields)).toEqual({
    ok: false,
    message: "Google refused the service account (400)",
  });
  // A private key that does not sign is refused before anything is sent.
  const none: { url: string; init: RequestInit | undefined }[] = [];
  const unsigned = await makeKeyTester({ anthropicUrl: "http://x", fetch: recordingFetch(200, none) })("vertex", { ...fields, serviceAccountJson: SA });
  expect(unsigned).toEqual({ ok: false, message: "The service account's private key does not sign" });
  expect(none).toEqual([]);
});

test("an added account's key is its own: apart from the host's, sealed whole, gone when cleared", () =>
  boot({ status: "needs-login" }, ({ sql, dir, config, svc }) =>
    Effect.gen(function* () {
      const inUse: string[] = [];
      const own = (id: string) =>
        makeAgentCredentialsService({ ...config, accountId: id, onKeyInUse: (on) => Effect.sync(() => void inUse.push(`${id}:${on}`)) });
      yield* own("acc-lab").setKey("anthropic", { apiKey: KEY });
      expect(yield* own("acc-lab").turnEnv).toEqual({ ANTHROPIC_API_KEY: KEY });
      expect(yield* own("acc-lab").keyInUse).toBe(true);
      // Neither the host nor another account sees it.
      expect(yield* svc.turnEnv).toEqual({});
      expect((yield* svc.get).provider).toBeNull();
      expect(yield* own("acc-other").turnEnv).toEqual({});
      const [row] = yield* sql<{ sealed: string }>`SELECT sealed FROM account_api_keys WHERE account_id = 'acc-lab'`;
      expect(row?.sealed).not.toContain(KEY);
      expect(row?.sealed).not.toContain("anthropic");
      const tested = yield* own("acc-lab").test;
      expect(tested).toMatchObject({ provider: "anthropic", lastTest: { ok: true }, summary: { state: "ready" } });
      expect(JSON.stringify(tested)).not.toContain(KEY);
      // Back to the CLI's own login, the key kept; then the key again.
      yield* own("acc-lab").setMethod("subscription");
      expect(yield* own("acc-lab").turnEnv).toEqual({});
      yield* own("acc-lab").setMethod("api-key");
      expect(yield* own("acc-lab").turnEnv).toEqual({ ANTHROPIC_API_KEY: KEY });
      // Vertex's file is the account's too.
      yield* own("acc-lab").setKey("vertex", { projectId: "p", region: "us-east5", serviceAccountJson: SA });
      const file = join(dir, vertexKeyFileOf("acc-lab"));
      expect((yield* own("acc-lab").turnEnv).GOOGLE_APPLICATION_CREDENTIALS).toBe(file);
      expect(existsSync(file)).toBe(true);
      expect(existsSync(join(dir, VERTEX_KEY_FILE))).toBe(false);
      yield* own("acc-lab").clearKey;
      expect(existsSync(file)).toBe(false);
      expect(yield* sql`SELECT 1 FROM account_api_keys`).toEqual([]);
      expect(inUse).toEqual(["acc-lab:true", "acc-lab:false", "acc-lab:true", "acc-lab:true", "acc-lab:false"]);
    }),
  ));

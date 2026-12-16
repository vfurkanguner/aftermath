import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * The auth Worker run locally as Cloudflare runs it (AFT-546): `wrangler`'s `unstable_startWorker`
 * puts `infra/auth-worker` in workerd with its real bindings (the relay's Durable Object, a local
 * D1 with the real migrations applied by `wrangler d1 migrations apply --local`). Nothing reaches
 * Cloudflare. Needs `npm ci` in infra/auth-worker (its wrangler).
 */

const WORKER_DIR = fileURLToPath(new URL("../../infra/auth-worker/", import.meta.url));
const WRANGLER_CLI = join(WORKER_DIR, "node_modules/wrangler/bin/wrangler.js");
const WRANGLER_API = join(WORKER_DIR, "node_modules/wrangler/wrangler-dist/cli.js");

const EC = { name: "ECDSA", namedCurve: "P-256" } as const;
const enc = new TextEncoder();
const b64url = (bytes: ArrayBuffer | Uint8Array): string => Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString("base64url");

export interface LocalWorker {
  /** `http://localhost:<port>`: where the Worker answers, and the relay URL it hands out (`RELAY_URL`). */
  readonly origin: string;
  /** The tokens' issuer: the local server presents requests under the configured route's host. */
  readonly issuer: string;
  /** An access token for `sub` from `clientId`, signed with the Worker's own key (as `/token` would). */
  readonly accessToken: (sub: string, clientId: "aftermath-desktop" | "aftermath-ios") => Promise<string>;
  readonly stop: () => Promise<void>;
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

export const wranglerInstalled = (): boolean => existsSync(WRANGLER_CLI) && existsSync(WRANGLER_API);

const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Every wrangler step is bounded: a step that hangs fails the test instead of the whole run. */
const WRANGLER_STEP_MS = 60_000;
const START_MS = 60_000;
const STOP_MS = 15_000;

/** `promise`, or a rejection naming `what` after `ms`. */
const within = <T>(promise: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms);
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
};

const wrangler = (args: string[], persist: string, what: string): void => {
  const run = spawnSync(process.execPath, [WRANGLER_CLI, ...args, "--local", "--persist-to", persist], {
    cwd: WORKER_DIR,
    encoding: "utf8",
    timeout: WRANGLER_STEP_MS,
    killSignal: "SIGKILL",
    // No prompt, no telemetry: a question nobody answers would hang the step.
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" },
  });
  if (run.error !== undefined) throw new Error(`${what}: ${run.error.message}`);
  if (run.status !== 0) throw new Error(`${what} failed: ${run.stderr || run.stdout}`);
};

/** `accounts`: the accounts the test signs tokens for (a Mac's row must belong to a real account). */
export const startLocalWorker = async (accounts: readonly string[] = []): Promise<LocalWorker> => {
  if (!accounts.every((a) => ACCOUNT_ID.test(a))) throw new Error("account ids: letters, digits, - and _");
  if (!wranglerInstalled()) throw new Error(`wrangler is not installed: run \`npm ci\` in ${WORKER_DIR}`);
  const persist = mkdtempSync(join(tmpdir(), "aftermath-local-worker-"));
  wrangler(["d1", "migrations", "apply", "aftermath-auth"], persist, "d1 migrations");
  if (accounts.length > 0) {
    const values = accounts.map((a) => `('${a}', NULL, 0, 0)`).join(", ");
    wrangler(["d1", "execute", "aftermath-auth", "--command", `INSERT INTO accounts (id, email, email_verified, created_at) VALUES ${values}`], persist, "seeding accounts");
  }

  const keys = await crypto.subtle.generateKey(EC, true, ["sign", "verify"]);
  const kid = `k-e2e-${b64url(crypto.getRandomValues(new Uint8Array(4)))}`;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.privateKey)), kid };
  const { unstable_startWorker } = (await import(WRANGLER_API)) as {
    unstable_startWorker: (o: unknown) => Promise<{ ready: Promise<void>; url: Promise<URL>; dispose: () => Promise<void> }>;
  };
  const port = await freePort();
  const origin = `http://localhost:${port}`;
  const worker = await within(
    unstable_startWorker({
      config: join(WORKER_DIR, "wrangler.jsonc"),
      bindings: { SIGNING_KEY: { type: "plain_text", value: JSON.stringify(jwk) }, RELAY_URL: { type: "plain_text", value: origin } },
      dev: { remote: false, persist, inspector: false, server: { hostname: "localhost", port } },
    }),
    START_MS,
    "starting the local Worker",
  );
  /** Stops workerd (bounded: a stuck dispose must not keep the test process alive) and drops its state. */
  const stop = async () => {
    await within(worker.dispose(), STOP_MS, "stopping the local Worker").catch(() => undefined);
    rmSync(persist, { recursive: true, force: true });
  };
  let issuer: string;
  try {
    await within(worker.ready, START_MS, "the local Worker getting ready");
    const discovery = (await (await fetch(`${origin}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10_000) })).json()) as { issuer: string };
    issuer = discovery.issuer;
  } catch (error) {
    await stop();
    throw error;
  }

  const accessToken = async (sub: string, clientId: string): Promise<string> => {
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(enc.encode(JSON.stringify({ alg: "ES256", kid, typ: "at+jwt" })));
    const payload = b64url(enc.encode(JSON.stringify({ iss: issuer, aud: issuer, sub, client_id: clientId, scope: "directory", iat: now, exp: now + 3600 })));
    const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, enc.encode(`${header}.${payload}`));
    return `${header}.${payload}.${b64url(sig)}`;
  };

  return {
    origin,
    issuer,
    accessToken,
    stop,
  };
};

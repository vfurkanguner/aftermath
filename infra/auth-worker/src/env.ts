/*
 * The Worker's bindings, secrets and vars (README "Secrets and vars"). Only the shapes this Worker
 * uses are declared, so it needs no `@cloudflare/workers-types`; a D1 database, a `send_email`
 * binding and Rate Limiting bindings satisfy them, and the unit tests pass in-memory fakes.
 */

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  meta: { changes: number };
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<D1Result[]>;
}

/** An R2 bucket binding (`r2_buckets`): what deleting a host's backups needs. */
export interface BackupBucket {
  list(options: { prefix: string; limit?: number }): Promise<{ objects: { key: string }[] }>;
  delete(keys: string[]): Promise<void>;
}

/** Cloudflare Email Sending's Workers binding (`send_email`). Throws when the send fails. */
export interface SendEmail {
  send(message: { to: string; from: { email: string; name?: string }; subject: string; text: string; html: string }): Promise<unknown>;
}

/** A Workers Rate Limiting binding (`ratelimits`). */
export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** An R2 bucket (`r2_buckets`): only what sharing uses. */
export interface Bucket {
  put(key: string, value: Uint8Array): Promise<unknown>;
  get(key: string, options: { range: { offset: number; length: number } }): Promise<{ body: ReadableStream } | null>;
  delete(key: string): Promise<void>;
}

/** A Durable Object namespace (`durable_objects.bindings`): only what the relay uses. */
export interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

export interface Env {
  DB: D1Database;
  /** Shared artifacts' files. Absent, or without `SHARE_URL`: sharing answers 503. */
  SHARES?: Bucket;
  /** The origin shared artifacts are shown on: a second host of this Worker, never the sign-in's. */
  SHARE_URL?: string;
  /** This Worker's own origin (the issuer), for the shares' host to send people to sign in at. */
  AUTH_URL?: string;
  /** Shares made, replaced and ended, per account. */
  SHARE_LIMITER?: RateLimit;
  /** The origin webhooks are called at: another host of this Worker. Unset: this Worker's own. */
  HOOK_URL?: string;
  /** What a Mac asks about its hooks, per account. */
  HOOK_LIMITER?: RateLimit;
  /** The Slack app's client id. */
  SLACK_CLIENT_ID?: string;
  /** Its client secret (secret). Workspaces' tokens are encrypted with a key derived from it. */
  SLACK_CLIENT_SECRET?: string;
  /** Its signing secret (secret): every event is checked with it. */
  SLACK_SIGNING_SECRET?: string;
  /** AFT-546: one relay room (`RelayObject`) per host Mac. Absent: the relay routes answer 503. */
  RELAY?: DurableObjectNamespace;
  /** Relay tickets minted per account (wrangler.jsonc `ratelimits`). */
  RELAY_LIMITER?: RateLimit;
  /** Where devices reach relay rooms when the relay runs elsewhere (our own server); unset: this Worker. */
  RELAY_URL?: string;
  EMAIL?: SendEmail;
  /** Email links started per client IP (wrangler.jsonc `ratelimits`). */
  EMAIL_IP_LIMITER?: RateLimit;
  /** `/token` and `/revoke` calls per client IP. */
  TOKEN_LIMITER?: RateLimit;
  /** Pushes sent and devices registered, per account (`/push/*`). */
  PUSH_ACCOUNT_LIMITER?: RateLimit;
  /** Pushes sent, per device token. */
  PUSH_DEVICE_LIMITER?: RateLimit;
  /** The APNs key's `.p8` text (secret): set, Macs signed in to an account push through `/push/send`. */
  APNS_PRIVATE_KEY?: string;
  /** That key's Key ID (secret). */
  APNS_KEY_ID?: string;
  /** The Apple Developer Team ID the APNs key belongs to (secret). */
  APNS_TEAM_ID?: string;
  /** The `apns-topic` (the iOS app's bundle id); default `co.getaftermath.ios`. */
  APNS_TOPIC?: string;
  /** The P-256 private JWK that signs every token (secret). */
  SIGNING_KEY?: string;
  /** During a rotation: the previous key's public JWK, still listed in `/jwks` (var or secret). */
  SIGNING_KEY_PREVIOUS?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  APPLE_SERVICES_ID?: string;
  APPLE_TEAM_ID?: string;
  APPLE_KEY_ID?: string;
  /** The Sign in with Apple key's `.p8` text (PKCS#8 PEM). */
  APPLE_PRIVATE_KEY?: string;
  /** The iOS app's bundle id: the audience of a native Sign in with Apple ID token. */
  APPLE_BUNDLE_ID?: string;
  /** "1": only `TESTERS` may sign in (a test deployment, where a test card would buy anyone a real host). */
  TESTERS_ONLY?: string;
  /** Their emails, comma-separated (secret). None set: nobody signs in. */
  TESTERS?: string;
  /** "1" turns email links on (needs Workers Paid and a verified sender domain). */
  EMAIL_ENABLED?: string;
  /** `signin@example.com` or `Aftermath <signin@example.com>`. */
  EMAIL_FROM?: string;
  /** Cloud hosts' image (`registry/aftermath-host:<version>`); a new value is rolled out to hosts. */
  CLOUD_IMAGE?: string;
  /** Minutes without activity before a new cloud host sleeps (default 30). */
  CLOUD_IDLE_MINUTES?: string;
  /** The packages sold, per size: a month in US cents, its hours, agents at once, hours added at once, their cents, the most a month costs: `standard=2000:150:4:50:500:5500,large=3500:150:8:50:1000:10500`. Unset: hosts are free. */
  CLOUD_PACKAGES?: string;
  /** Stripe's secret (or restricted) key (secret): set with `CLOUD_PACKAGES`, a host needs a package. */
  STRIPE_SECRET_KEY?: string;
  /** The signing secret of the webhook endpoint `/stripe/webhook` (secret). */
  STRIPE_WEBHOOK_SECRET?: string;
  /** `managed`: Stripe is the seller and handles tax (Managed Payments); `automatic`: Stripe Tax counts it, the company files it; unset: none. */
  STRIPE_TAX?: string;
  /** The Stripe tax code of what is sold. */
  STRIPE_TAX_CODE?: string;
  /** The R2 bucket of cloud hosts' daily backups (binding); backups are on once this and every `BACKUP_*` is set. */
  BACKUPS?: BackupBucket;
  /** That bucket's name. */
  BACKUP_BUCKET?: string;
  /** The Cloudflare account that holds it. */
  BACKUP_ACCOUNT_ID?: string;
  /** The access key id of an R2 token with Object Read & Write on that bucket only: hosts' short-lived keys are derived from it. */
  BACKUP_PARENT_KEY_ID?: string;
  /** That token's secret access key (secret), which signs those keys. */
  BACKUP_SECRET_KEY?: string;
  /** Backups' passwords are derived from it (secret). Lost or changed, no earlier backup can be read. */
  BACKUP_PASSWORD_KEY?: string;
  /** Hetzner Cloud API token (secret): set, cloud hosts run at Hetzner. */
  HETZNER_TOKEN?: string;
  /** A standard host's server types to try in order (comma-separated; a sold-out one falls to the next). */
  HETZNER_SERVER_TYPES?: string;
  /** The same for a large host. */
  HETZNER_SERVER_TYPES_LARGE?: string;
  /** Locations offered, the first the default (comma-separated; default hel1,fsn1,nbg1). */
  HETZNER_LOCATIONS?: string;
  /** The servers' OS image (default `docker-ce`: Ubuntu with Docker; or the id of a snapshot made by `infra/cloud-host/bake-image.sh`); the Aftermath image runs on it in Docker. */
  HETZNER_OS_IMAGE?: string;
  /**
   * The suffix of hosts' public names: `<ip with dashes>.<suffix>` (e.g. `203-0-113-10.sslip.io`),
   * which must resolve to that IP — `sslip.io` does so by itself, or a wildcard record of your own.
   * Caddy then gets a public certificate for it, which clients verify. Unset: `sslip.io` (the
   * apps' TLS checks the certificate, so a bare IP with Caddy's own certificate is unreachable).
   */
  CLOUD_HOST_DOMAIN?: string;
  /**
   * Our own domain for hosts (`hosts.example.com`), their first name; `CLOUD_HOST_DOMAIN`'s stays the
   * second. Each host gets an A record in the zone `CLOUD_DNS_ZONE_ID` with `CLOUD_DNS_TOKEN` (secret;
   * a Cloudflare API token: DNS Edit, that zone only). All three, or none is used.
   */
  CLOUD_OWN_DOMAIN?: string;
  CLOUD_DNS_ZONE_ID?: string;
  CLOUD_DNS_TOKEN?: string;
  /**
   * This deployment's id (`prod`, `staging`…): a label on every resource it makes at the provider.
   * The orphan sweep acts only on servers with it; unset, nothing is swept. One Hetzner project
   * serves one deployment all the same.
   */
  CLOUD_DEPLOYMENT?: string;
  /**
   * Servers kept ready so a wake is quicker, per region and size (`hel1/standard:1,hel1/large:1`; at most 5
   * in all). Each is billed all month. Unset or malformed: none. Needs `CLOUD_DEPLOYMENT` and `AUTH_URL`.
   */
  CLOUD_WARM?: string;
  /**
   * `on`: managed hosts offer "Sign in with your Claude account" (the owner's own subscription,
   * signed in to the official Claude Code CLI on the host). Anything else, or unset: off. Turn it on
   * only after Anthropic confirmed in writing that this Agent SDK use is approved.
   */
  CLOUD_SUBSCRIPTION_SIGNIN?: string;
}

const set = (value: string | undefined): value is string => value !== undefined && value.trim() !== "";

export type WebProvider = "apple" | "google" | "email";

/** Which providers this deployment offers: a provider whose vars are missing is not offered. */
export const providers = (env: Env) => ({
  google: set(env.GOOGLE_CLIENT_ID) && set(env.GOOGLE_CLIENT_SECRET),
  apple: set(env.APPLE_SERVICES_ID) && set(env.APPLE_TEAM_ID) && set(env.APPLE_KEY_ID) && set(env.APPLE_PRIVATE_KEY),
  appleNative: set(env.APPLE_BUNDLE_ID),
  email: env.EMAIL_ENABLED?.trim() === "1" && set(env.EMAIL_FROM) && env.EMAIL !== undefined,
});

export const offered = (env: Env, provider: WebProvider): boolean => providers(env)[provider];

import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { handle } from "../../infra/auth-worker/src/app";
import type { Env } from "../../infra/auth-worker/src/env";
import { randomToken, sha256b64url, signingKeys, signJwt } from "../../infra/auth-worker/src/jose";
import { DIRECTORY_SCOPE, TYP } from "../../infra/auth-worker/src/oidc";
import { d1 } from "../../infra/auth-worker/test/harness";

/*
 * The real auth Worker's teams and shared artifacts (`/shares`) routes behind the fake issuer (`fake-oidc.ts`, `teams: true`): the
 * Worker's own `handle` on an in-memory SQLite database with the real migrations, so Settings ›
 * Organization and Share board talk to the same code the cloud runs (`/cloud/boards` included). The fake issuer checks the app's access token
 * (its own) and forwards the call here as that account, re-signed with this Worker's key; each fake
 * account exists here with its verified email. Invite emails are kept in `mail`, not sent.
 */

const MIGRATIONS = ["0001_init.sql", "0002_cloud.sql", "0003_cloud_requests.sql", "0004_team_permissions.sql", "0005_team_policy.sql", "0006_shared_boards.sql", "0007_shared_board_access.sql", "0010_team_logo_invite_links.sql", "0011_server_started.sql", "0011_shares.sql", "0012_cloud_hours.sql", "0013_cloud_packages.sql", "0014_cloud_backups.sql", "0015_cloud_unpaid.sql", "0016_cloud_identity.sql", "0017_share_access.sql", "0018_cloud_warm.sql", "0019_hooks.sql"].map(
  (m) => new URL(`../../infra/auth-worker/migrations/${m}`, import.meta.url),
);

/** What the fake Slack signs its events with. */
export const SLACK_SIGNING = "e2e-signing-secret";

export type TeamsMail = { to: string; subject: string; text: string };
export type RosterMember = { accountId: string; role: string; permissions: string[]; projects: string[] | null };

export type FakeTeams = {
  /** Answers one of the app's `/shares…`, `/cloud/teams…` or `/cloud/invites…` calls as `sub`. */
  forward(req: IncomingMessage, body: string, sub: string): Promise<Response>;
  /** Calls the Worker as `sub` from the test (to set up what the UI cannot, e.g. a team's host). */
  api(sub: string, path: string, method?: string, body?: unknown): Promise<Response>;
  /** Calls the Worker as the outside does, with no account: a webhook, Slack's events, a page. */
  open(path: string, init?: RequestInit): Promise<Response>;
  /** What was posted to the fake Slack. */
  slackPosts: Record<string, string>[];
  /**
   * Adds a cloud host owned by the team (made by `createdBy`), so invites can give its projects;
   * answers its control token (what the host heartbeats with).
   */
  addTeamHost(teamId: string, hostId: string, createdBy: string): Promise<string>;
  /** The roster the team's host is given with its heartbeat (as `control-client.ts` asks for it). */
  roster(controlToken: string): Promise<RosterMember[]>;
  sqlite: DatabaseSync;
  mail: TeamsMail[];
};

export async function startFakeTeams(origin: string, accounts: readonly { sub: string; email: string }[]): Promise<FakeTeams> {
  const sqlite = new DatabaseSync(":memory:");
  for (const m of MIGRATIONS) sqlite.exec(readFileSync(m, "utf8"));
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const mail: TeamsMail[] = [];
  const objects = new Map<string, Uint8Array>();
  const slackPosts: Record<string, string>[] = [];
  /** Slack's API, as far as the Worker asks it: one workspace, one channel, one person. */
  const outbound: typeof fetch = async (input, init) => {
    const method = String(input).split("/api/")[1];
    const params = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
    const answer: Record<string, object> = {
      "oauth.v2.access": { access_token: "xoxb-e2e", team: { id: "T1", name: "Acme" }, authed_user: { id: "UOWNER" } },
      "users.conversations": { channels: [{ id: "C1", name: "bugs" }] },
      "users.info": { user: { profile: { display_name: "Mert" } } },
      "chat.postMessage": {},
    };
    if (method === "chat.postMessage") slackPosts.push(params);
    return Response.json({ ok: method !== undefined && method in answer, ...answer[method ?? ""] });
  };
  const env: Env = {
    HOOK_URL: "https://hooks.example.test",
    SLACK_CLIENT_ID: "e2e-client",
    SLACK_CLIENT_SECRET: "e2e-client-secret",
    SLACK_SIGNING_SECRET: SLACK_SIGNING,
    SHARE_URL: "https://share.example.test",
    SHARES: {
      put: async (key, value) => void objects.set(key, value.slice()),
      get: async (key, { range }) => ({ body: new Response(objects.get(key)!.slice(range.offset, range.offset + range.length)).body! }),
      delete: async (key) => void objects.delete(key),
    },
    DB: d1(sqlite),
    SIGNING_KEY: JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", signing.privateKey)), kid: "k-e2e-teams" }),
    EMAIL_ENABLED: "1",
    EMAIL_FROM: "Aftermath <team@example.test>",
    EMAIL: { send: async (m) => void mail.push({ to: m.to, subject: m.subject, text: m.text }) },
  };
  const keys = await signingKeys(env.SIGNING_KEY, undefined);
  const nowS = () => Math.floor(Date.now() / 1000);
  for (const a of accounts) sqlite.prepare("INSERT INTO accounts (id, email, email_verified, created_at) VALUES (?, ?, 1, ?)").run(a.sub, a.email, nowS());

  const token = (sub: string) =>
    signJwt(keys, TYP.access, { iss: origin, aud: origin, sub, client_id: "aftermath-desktop", scope: DIRECTORY_SCOPE, iat: nowS(), exp: nowS() + 600, jti: randomToken(16) });
  const call = async (sub: string, path: string, method: string, body: string | undefined): Promise<Response> =>
    handle(
      new Request(`${origin}${path}`, {
        method,
        headers: { authorization: `Bearer ${await token(sub)}`, "content-type": "application/json", accept: "application/json" },
        ...(body === undefined || body === "" ? {} : { body }),
      }),
      env,
      { deferWork: (work) => void work(), fetch: outbound },
    );

  return {
    open: (path, init) => handle(new Request(`${origin}${path}`, init), env, { deferWork: (work) => void work(), fetch: outbound }),
    slackPosts,
    // The query goes along (`GET /cloud/boards?remote=…`).
    forward: (req, body, sub) => call(sub, req.url ?? "", req.method ?? "GET", body),
    api: (sub, path, method = "GET", body) => call(sub, path, method, body === undefined ? undefined : JSON.stringify(body)),
    addTeamHost: async (teamId, hostId, createdBy) => {
      const token = randomToken(32);
      sqlite
        .prepare(
          `INSERT INTO cloud_hosts (id, owner_kind, owner_id, name, region, size, state, state_at, image, idle_minutes, last_active_at, control_hash, created_by, created_at)
           VALUES (?, 'team', ?, ?, 'fsn1', 'cx22', 'running', ?, 'e2e', 30, ?, ?, ?, ?)`,
        )
        .run(hostId, teamId, "Team box", nowS(), nowS(), await sha256b64url(token), createdBy, nowS());
      return token;
    },
    roster: async (controlToken) => {
      const res = await handle(
        new Request(`${origin}/cloud/host/heartbeat`, {
          method: "POST",
          headers: { authorization: `Bearer ${controlToken}`, "content-type": "application/json" },
          body: JSON.stringify({ active: false }),
        }),
        env,
        { deferWork: (work) => void work() },
      );
      if (res.status !== 200) throw new Error(`heartbeat answered ${res.status}`);
      return ((await res.json()) as { members: RosterMember[] }).members;
    },
    sqlite,
    mail,
  };
}

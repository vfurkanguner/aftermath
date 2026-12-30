import { type ForgeAccount, type ForgeAccounts, type ForgeKind, forgeOfHost, ForgeRefused, ForgeRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { homedir } from "node:os";
import type { Sealer } from "../../auth/sealed.js";
import { dbBoundary } from "../../handlers/chat.js";
import { resolveGh, runGh } from "../gh.js";
import { httpClient } from "./client.js";
import { glabFor } from "./glab.js";
import { apiRoot, forgeAt, type ForgeLogin, setForgeLogins } from "./index.js";
import { ForgeError, type Me } from "./types.js";

/*
 * The owner's accounts at GitLab, Bitbucket, Gitea and Forgejo: one per host. The token is sealed
 * at rest with the data key and leaves this machine only to its own server; the RPCs say who it is
 * of, never what it is.
 */

interface Row {
  readonly host: string;
  readonly kind: ForgeKind;
  readonly name: string;
  readonly base: string;
  readonly login: string;
  readonly sealed: string;
}

const HOME_OF: Readonly<Record<ForgeKind, string>> = { gitlab: "https://gitlab.com", bitbucket: "https://bitbucket.org", gitea: "https://codeberg.org" };
const TOKEN = /^[\x21-\x7e]{8,1000}$/;
const EMAIL = /^[^\s:@]+@[^\s:@]+$/;
/** This machine or its own network: the only places plain http is taken. */
const NEAR = /^(?:localhost|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|\[::1\]|[a-z0-9-]+(?:\.(?:local|lan|home\.arpa|internal))?)$/;

/** The addresses a typed one can mean, the likeliest first; empty: none (pure). */
export const basesOf = (kind: ForgeKind, typed: string): ReadonlyArray<string> => {
  const text = typed.trim();
  if (text === "") return [HOME_OF[kind]];
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return [];
  }
  if (u.hostname === "" || u.username !== "" || u.password !== "" || forgeOfHost(u.hostname) === "github") return [];
  if (u.protocol !== "https:" && !(u.protocol === "http:" && NEAR.test(u.hostname))) return [];
  if (kind === "bitbucket" && u.hostname !== "bitbucket.org" && !NEAR.test(u.hostname)) return [];
  const path = u.pathname.replace(/\/+$/, "");
  // A repository's own page pasted: its host is what was meant.
  return path === "" ? [u.origin] : [`${u.origin}${path}`, u.origin];
};

const authorizationOf = (kind: ForgeKind, email: string, token: string): string =>
  kind === "bitbucket" ? `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}` : kind === "gitea" ? `token ${token}` : `Bearer ${token}`;

const accountOf = (r: Row): ForgeAccount => ({ kind: r.kind, host: r.host, name: r.name, login: r.login, via: "token" });

/** "Codeberg", "Forgejo" or "Gitea": they answer alike but for one address. */
const giteaName = async (base: string): Promise<string> => {
  if (new URL(base).hostname === "codeberg.org") return "Codeberg";
  try {
    const r = await fetch(`${base}/api/forgejo/v1/version`, { signal: AbortSignal.timeout(5_000), redirect: "error" });
    await r.body?.cancel();
    return r.ok ? "Forgejo" : "Gitea";
  } catch {
    return "Gitea";
  }
};

const refusal = (e: unknown): ForgeRefused => {
  const why = e instanceof ForgeError ? e.why : "unreadable";
  return new ForgeRefused({ reason: why === "account" ? "token" : why === "offline" || why === "limit" ? "offline" : "not-there" });
};

export const makeForgeAccounts = (sealer: Sealer | undefined) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = sql<Row>`SELECT host, kind, name, base, login, sealed FROM forge_accounts ORDER BY added_at`;
    const loginOf = (r: Row): ForgeLogin[] => {
      try {
        return sealer === undefined ? [] : [{ kind: r.kind, host: r.host, name: r.name, base: r.base, authorization: new TextDecoder().decode(sealer.open(r.sealed)) }];
      } catch {
        console.error("[server] forge accounts: one did not open");
        return [];
      }
    };
    const load = rows.pipe(Effect.map((all) => setForgeLogins(all.flatMap(loginOf))));
    yield* load.pipe(Effect.catchCause(() => Effect.sync(() => console.error("[server] forge accounts: could not be read"))));

    /** `glab`'s own sign-in at gitlab.com, asked when the list is looked at. */
    const byGlab: Effect.Effect<ReadonlyArray<ForgeAccount>> = Effect.promise(async () => {
      try {
        const client = await glabFor("GitLab", "gitlab.com");
        if (client === null) return [];
        const me = await forgeAt("gitlab", client, "gitlab.com", "GitLab", HOME_OF.gitlab, "").me();
        return [{ kind: "gitlab" as const, host: "gitlab.com", name: "GitLab", login: me.login, via: "cli" as const }];
      } catch {
        return [];
      }
    });
    const github = Effect.gen(function* () {
      if ((yield* Effect.promise(resolveGh)) === null) return { state: "missing" as const, login: "" };
      const r = yield* runGh(homedir(), ["api", "user", "--jq", ".login"]);
      return r.ok && r.stdout.trim() !== "" ? { state: "ready" as const, login: r.stdout.trim() } : { state: "signed-out" as const, login: "" };
    });

    const connect = (kind: ForgeKind, address: string, email: string, token: string) =>
      Effect.gen(function* () {
        if (sealer === undefined) return yield* Effect.fail(new ForgeRefused({ reason: "locked" }));
        const bases = basesOf(kind, address);
        if (bases.length === 0) return yield* Effect.fail(new ForgeRefused({ reason: "address" }));
        if (!TOKEN.test(token) || (kind === "bitbucket" && !EMAIL.test(email))) return yield* Effect.fail(new ForgeRefused({ reason: "token" }));
        const authorization = authorizationOf(kind, email, token);
        const [base, me, name] = yield* Effect.tryPromise({
          try: async (): Promise<[string, Me, string]> => {
            let last: unknown;
            for (const b of bases) {
              try {
                const who = await forgeAt(kind, httpClient("It", apiRoot(kind, b), authorization), "", "It", b, "").me();
                return [b, who, kind === "gitea" ? await giteaName(b) : kind === "gitlab" ? "GitLab" : "Bitbucket"];
              } catch (e) {
                last = e;
              }
            }
            throw last;
          },
          catch: refusal,
        });
        const row: Row = { host: new URL(base).hostname, kind, name, base, login: me.login, sealed: sealer.seal(new TextEncoder().encode(authorization)) };
        const keep = sql`INSERT INTO forge_accounts (host, kind, name, base, login, sealed, added_at)
          VALUES (${row.host}, ${row.kind}, ${row.name}, ${row.base}, ${row.login}, ${row.sealed}, ${Date.now()})
          ON CONFLICT(host) DO UPDATE SET kind = excluded.kind, name = excluded.name, base = excluded.base, login = excluded.login, sealed = excluded.sealed`;
        yield* keep.pipe(Effect.andThen(load), Effect.orDie);
        return accountOf(row);
      });

    return {
      list: Effect.gen(function* () {
        const [kept, gh, glab] = yield* Effect.all([Effect.orDie(rows), github, byGlab], { concurrency: 3 });
        const mine = kept.map(accountOf);
        return { github: gh, accounts: [...glab.filter((a) => !mine.some((m) => m.host === a.host)), ...mine] } satisfies ForgeAccounts;
      }),
      connect,
      disconnect: (host: string) => sql`DELETE FROM forge_accounts WHERE host = ${host}`.pipe(Effect.andThen(load), Effect.orDie),
    };
  });

export const forgeHandlersLayer = (sealer: Sealer | undefined) =>
  ForgeRpcs.toLayer(
    Effect.gen(function* () {
      const accounts = yield* makeForgeAccounts(sealer);
      return {
        ListForgeAccounts: () => accounts.list.pipe(dbBoundary("ListForgeAccounts")),
        ConnectForge: ({ kind, address, email, token }) => accounts.connect(kind, address, (email ?? "").trim(), token.trim()).pipe(dbBoundary("ConnectForge")),
        DisconnectForge: ({ host }) => accounts.disconnect(host).pipe(dbBoundary("DisconnectForge")),
      };
    }),
  );

import { FORGE_NAMES, type ForgeKind, forgeOfHost, type ForgePlace, normalizeGitRemote, ScmRefused } from "@aftermath/contracts";
import { Effect } from "effect";
import { bitbucket } from "./bitbucket.js";
import { type Client, httpClient } from "./client.js";
import { gitea } from "./gitea.js";
import { gitlab } from "./gitlab.js";
import { glabFor } from "./glab.js";
import { originUrl } from "../remote.js";
import { type Forge, ForgeError } from "./types.js";

/* Which place a repository lives at, by its `origin`, and how to ask it. GitHub is not one of these: `gh.ts`. */

/** A signed-in account, as kept for this process. `base`: the service's own address. */
export interface ForgeLogin {
  readonly kind: ForgeKind;
  readonly host: string;
  readonly name: string;
  readonly base: string;
  readonly authorization: string;
}

/** Filled by the accounts' service at its start and on every change (`accounts.ts`). */
const logins = new Map<string, ForgeLogin>();
let changes = 0;
/** Goes up when who is signed in changes. */
export const loginChanges = (): number => changes;
export const setForgeLogins = (all: ReadonlyArray<ForgeLogin>): void => {
  changes += 1;
  logins.clear();
  for (const l of all) logins.set(l.host, l);
};

const BITBUCKET_API = "https://api.bitbucket.org/2.0/";
/** The service's API root under its address. A test's own Bitbucket stands at another address. */
export const apiRoot = (kind: ForgeKind, base: string): string => {
  const at = base.replace(/\/+$/, "");
  if (kind === "bitbucket") return at === "https://bitbucket.org" ? BITBUCKET_API : `${at}/2.0/`;
  return `${at}/api/${kind === "gitlab" ? "v4" : "v1"}/`;
};

export const forgeAt = (kind: ForgeKind, client: Client, host: string, name: string, base: string, path: string): Forge => {
  const origin = new URL(base).origin;
  if (kind === "gitlab") return gitlab({ client, host, name, origin, path });
  return kind === "gitea" ? gitea({ client, host, name, origin, path }) : bitbucket({ client, host, name, path });
};

/** Hosts that only take ssh for another one. */
const SSH_ONLY: Readonly<Record<string, string>> = { "altssh.gitlab.com": "gitlab.com", "altssh.bitbucket.org": "bitbucket.org" };

export interface Place {
  readonly kind: ForgeKind;
  readonly host: string;
  readonly path: string;
}
/** Where a remote's address leads, when that is not GitHub (pure but for the known accounts). */
export const placeOf = (remote: string): Place | null => {
  const at = normalizeGitRemote(remote);
  if (at === null) return null;
  const cut = at.indexOf("/");
  const host = SSH_ONLY[at.slice(0, cut)] ?? at.slice(0, cut);
  const login = logins.get(host);
  const kind = login?.kind ?? forgeOfHost(host);
  if (kind === null || kind === "github") return null;
  let path = at.slice(cut + 1);
  // A service under a folder of its host: `https://host/git/owner/name`.
  const under = login === undefined ? "" : new URL(login.base).pathname.replace(/^\/+|\/+$/g, "").toLowerCase();
  if (under !== "" && path.startsWith(`${under}/`)) path = path.slice(under.length + 1);
  const parts = path.split("/");
  const fits = kind === "gitlab" ? parts.length >= 2 : parts.length === 2;
  return fits && parts.every((p) => /^[a-z0-9._~-]+$/.test(p) && p !== "." && p !== "..") ? { kind, host, path } : null;
};

export const nameOf = (kind: ForgeKind, host: string): string => logins.get(host)?.name ?? (host === "codeberg.org" ? "Codeberg" : FORGE_NAMES[kind]);

/** Nobody is signed in there: says which place to connect. */
export class NotConnected extends ForgeError {
  constructor(readonly place: ForgePlace) {
    super("account", `Connect ${place.name} to see and open pull requests`);
  }
}

const unconnected =
  (place: ForgePlace): Client =>
  () =>
    Promise.reject(new NotConnected(place));

/** The place of a remote's address; null: GitHub, or not known (which `gh` answers for). */
export const forgeOfRemote = async (remote: string): Promise<Forge | null> => {
  const place = placeOf(remote);
  if (place === null) return null;
  const { kind, host, path } = place;
  const name = nameOf(kind, host);
  const login = logins.get(host);
  const client =
    login !== undefined ? httpClient(name, apiRoot(kind, login.base), login.authorization) : kind === "gitlab" ? await glabFor(name, host) : null;
  const wants: ForgePlace = { kind, host, name };
  const signedIn: Client | null =
    client === null
      ? null
      : async (at, ask) => {
          try {
            return await client(at, ask);
          } catch (e) {
            // The token ended or was taken back.
            throw e instanceof ForgeError && e.why === "account" ? new NotConnected(wants) : e;
          }
        };
  return forgeAt(kind, signedIn ?? unconnected(wants), host, name, login?.base ?? `https://${host}`, path);
};

/** A project folder's place; null: GitHub, not known, or no remote. */
export const forgeOfFolder = (dir: string): Effect.Effect<Forge | null> =>
  originUrl(dir).pipe(Effect.flatMap((url) => (url === null ? Effect.succeed(null) : Effect.promise(() => forgeOfRemote(url)))));

/** One question to a place, its failure as `ForgeError`. */
export const asking = <A>(ask: () => Promise<A>): Effect.Effect<A, ForgeError> =>
  Effect.tryPromise({ try: ask, catch: (e) => (e instanceof ForgeError ? e : new ForgeError("unreadable", "The answer could not be read")) });

/** For the owner's own click: why it could not be done. */
export const askingScm = <A>(ask: () => Promise<A>): Effect.Effect<A, ScmRefused> => asking(ask).pipe(Effect.mapError((e) => new ScmRefused({ reason: "gh", message: e.message })));

/** What a list shows in place of a project's rows. */
export const unavailableAt = (e: ForgeError): { readonly hint: string; readonly connect?: ForgePlace } => (e instanceof NotConnected ? { hint: e.message, connect: e.place } : { hint: e.message });

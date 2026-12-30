import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { DbError } from "./errors.js";

/*
 * Where a repository lives besides GitHub: GitLab, Bitbucket Cloud, and Gitea or Forgejo (Codeberg).
 * GitHub goes through the owner's `gh`; the others through an access token kept sealed on this
 * machine, or for GitLab the owner's `glab` when it is signed in.
 */

export const FORGES = ["gitlab", "bitbucket", "gitea"] as const;
export const ForgeKind = Schema.Literals(FORGES);
export type ForgeKind = typeof ForgeKind.Type;

export const FORGE_NAMES: Readonly<Record<ForgeKind, string>> = { gitlab: "GitLab", bitbucket: "Bitbucket", gitea: "Gitea or Forgejo" };

/** A page to connect: which kind, at which host. */
export const ForgePlace = Schema.Struct({ kind: ForgeKind, host: Schema.String, name: Schema.String });
export type ForgePlace = typeof ForgePlace.Type;

export const ForgeAccount = Schema.Struct({
  ...ForgePlace.fields,
  /** Who is signed in there. */
  login: Schema.String,
  /** `cli`: `glab`'s own sign-in; it is not kept here and cannot be removed here. */
  via: Schema.Literals(["token", "cli"]),
});
export type ForgeAccount = typeof ForgeAccount.Type;

/** GitHub's own row: the owner's `gh`. */
export const GithubState = Schema.Struct({ state: Schema.Literals(["ready", "signed-out", "missing"]), login: Schema.String });
export type GithubState = typeof GithubState.Type;

export const ForgeAccounts = Schema.Struct({ github: GithubState, accounts: Schema.Array(ForgeAccount) });
export type ForgeAccounts = typeof ForgeAccounts.Type;

/**
 * Why nothing was connected: `address` (not a server address, or plain http outside this network),
 * `not-there` (no such service answers), `token` (it does not let that token in), `offline`,
 * `locked` (this machine cannot keep secrets).
 */
export class ForgeRefused extends Schema.TaggedError<ForgeRefused>()("ForgeRefused", {
  reason: Schema.Literals(["address", "not-there", "token", "offline", "locked"]),
}) {}

export const ForgeRpcs = RpcGroup.make(
  Rpc.make("ListForgeAccounts", { payload: {}, success: ForgeAccounts, error: DbError }),
  /** Tries the token first; it is never returned, logged or shown again. One account per host. */
  Rpc.make("ConnectForge", {
    payload: {
      kind: ForgeKind,
      /** "git.company.com" or its URL; empty: the service's own. */
      address: Schema.String.check(Schema.isMaxLength(300)),
      /** Bitbucket: the Atlassian account the token is of. */
      email: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(320))),
      token: Schema.String.check(Schema.isMaxLength(1000)),
    },
    success: ForgeAccount,
    error: Schema.Union([ForgeRefused, DbError]),
  }),
  Rpc.make("DisconnectForge", { payload: { host: Schema.String }, error: DbError }),
);

const label = (host: string, word: string): boolean => host.split(".").some((l) => l === word || l.startsWith(`${word}-`) || l.endsWith(`-${word}`));

/** What runs at a host, as far as its name says (pure); null: not known by its name. */
export const forgeOfHost = (host: string): ForgeKind | "github" | null => {
  const h = host.toLowerCase();
  if (h === "github.com" || h.endsWith(".github.com") || label(h, "github")) return "github";
  if (h === "bitbucket.org" || h.endsWith(".bitbucket.org")) return "bitbucket";
  if (h === "codeberg.org" || h === "gitea.com" || label(h, "gitea") || label(h, "forgejo")) return "gitea";
  return label(h, "gitlab") ? "gitlab" : null;
};

/** What a pull request's or issue's page is on, in words, from its address (pure). */
export const placeName = (url: string): string | null => {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.hostname === "codeberg.org") return "Codeberg";
  if (u.pathname.includes("/-/")) return "GitLab";
  if (/\/pull-requests\/\d+/.test(u.pathname)) return "Bitbucket";
  if (/\/pull\/\d+/.test(u.pathname)) return "GitHub";
  const known = forgeOfHost(u.hostname);
  if (known === "github") return "GitHub";
  return known === "gitlab" || known === "bitbucket" ? FORGE_NAMES[known] : null;
};

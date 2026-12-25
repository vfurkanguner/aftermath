import { Schema } from "effect";

/*
 * A project's allowed hosts (`allowedHosts.<projectId>`): the only internet hosts its sandboxed
 * shell commands may reach, on an agent whose sandbox can filter by host
 * (`AgentAdapter.limitsHosts`: Claude and Codex). Off by default: the network then stays open (ruling R9-4).
 * On, the list is the package registries, the host of the project's git remote and the owner's own.
 * Not covered: WebFetch and WebSearch, MCP servers, the other agents, and the test suites and merge
 * checks Aftermath runs.
 */

export const ALLOWED_HOSTS_KEY_PREFIX = "allowedHosts";
/** The most hosts an owner's own list holds. */
export const ALLOWED_HOSTS_MAX = 128;
/** The longest `SetAllowedHosts` value, in UTF-16 units. */
export const ALLOWED_HOSTS_INPUT_MAX = 8_192;

/** The package registries installs need: always on the list. */
export const REGISTRY_HOSTS: ReadonlyArray<string> = [
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "npm.jsr.io",
  "jsr.io",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "rubygems.org",
  "index.rubygems.org",
  "proxy.golang.org",
  "sum.golang.org",
  "repo.maven.apache.org",
  "repo1.maven.org",
  "api.nuget.org",
  "cdn.cocoapods.org",
];

const HOST_MAX = 253;
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOST = new RegExp(`^${LABEL}(?:\\.${LABEL})+$`);
const WILDCARD = "*.";

/** An exact host name with a dot (an IPv4 address passes too), lower case. */
export const isHostName = (host: string): boolean => host.length <= HOST_MAX && HOST.test(host);

/** An entry of the list: a host, or `*.example.com` (its subdomains; never `*` or `*.com`). */
const isEntry = (entry: string): boolean => isHostName(entry.startsWith(WILDCARD) ? entry.slice(WILDCARD.length) : entry);

const SEPARATOR = /[\s,]+/;
const tokensOf = (raw: string): ReadonlyArray<string> =>
  raw
    .split(SEPARATOR)
    .filter((t) => t !== "")
    .map((t) => t.toLowerCase());

/** The hosts in `raw` (separated by commas or whitespace): invalid ones dropped, duplicates once. */
export const parseAllowedHosts = (raw: string): ReadonlyArray<string> => [...new Set(tokensOf(raw).filter(isEntry))].slice(0, ALLOWED_HOSTS_MAX);

export const formatAllowedHosts = (hosts: ReadonlyArray<string>): string => hosts.join(", ");

export type AllowedHostsIssue = { readonly kind: "invalid-host"; readonly host: string } | { readonly kind: "too-many" };

/** Why a list the owner typed is refused; `null`: it is fine. */
export const allowedHostsIssue = (raw: string): AllowedHostsIssue | null => {
  const tokens = tokensOf(raw);
  const invalid = tokens.find((t) => !isEntry(t));
  if (invalid !== undefined) return { kind: "invalid-host", host: invalid };
  return new Set(tokens).size > ALLOWED_HOSTS_MAX ? { kind: "too-many" } : null;
};

/** Whether `host` is on `list`, as the sandbox matches it: exactly, or under a `*.` entry. */
export const hostAllowed = (host: string, list: ReadonlyArray<string>): boolean =>
  list.some((entry) => (entry.startsWith(WILDCARD) ? host.endsWith(entry.slice(1)) : host === entry));

/** A project's allowed hosts. `builtIn`: always on the list while it is `on`. */
export const AllowedHosts = Schema.Struct({
  on: Schema.Boolean,
  hosts: Schema.Array(Schema.String),
  builtIn: Schema.Array(Schema.String),
});
export type AllowedHosts = typeof AllowedHosts.Type;

/** The whole list a turn gets. */
export const allAllowedHosts = (a: AllowedHosts): ReadonlyArray<string> => [...new Set([...a.builtIn, ...a.hosts])];

const BLOCKED_PREFIX = "Network blocked: ";
/** The card's activity line for a host the sandbox refused; the drawer offers to allow it. */
export const blockedHostLine = (host: string): string => `${BLOCKED_PREFIX}${host}`;
/** The host of a `blockedHostLine`; `null` for any other line. */
export const blockedHostOf = (line: string): string | null => {
  const host = line.startsWith(BLOCKED_PREFIX) ? line.slice(BLOCKED_PREFIX.length) : "";
  return isHostName(host) ? host : null;
};

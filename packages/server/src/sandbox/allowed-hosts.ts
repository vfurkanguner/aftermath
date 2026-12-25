import {
  ALLOWED_HOSTS_KEY_PREFIX,
  ALLOWED_HOSTS_MAX,
  allAllowedHosts,
  type AllowedHosts,
  allowedHostsIssue,
  CardInvalid,
  isHostName,
  parseAllowedHosts,
  REGISTRY_HOSTS,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import * as Settings from "../db/settings.js";
import { originUrl } from "../git/remote.js";

/*
 * A project's allowed hosts (contracts `allowed-hosts.ts`), stored as JSON under
 * `allowedHosts.<projectId>`. No row: off, the network is open. The chat service reads the list at
 * each turn's start; the settings RPCs and the card's "Allow" write it.
 */

export const allowedHostsKey = (projectId: string): string => `${ALLOWED_HOSTS_KEY_PREFIX}.${projectId}`;

interface Stored {
  readonly on: boolean;
  readonly hosts: ReadonlyArray<string>;
}

/** The stored row. One that cannot be read counts as on with no hosts of the owner's: never open. */
export const parseStored = (raw: string | undefined): Stored => {
  if (raw === undefined) return { on: false, hosts: [] };
  try {
    const value = JSON.parse(raw) as { on?: unknown; hosts?: unknown } | null;
    if (typeof value === "object" && value !== null && typeof value.on === "boolean" && Array.isArray(value.hosts)) {
      return { on: value.on, hosts: parseAllowedHosts(value.hosts.filter((h) => typeof h === "string").join(" ")) };
    }
  } catch {
    // Falls through.
  }
  return { on: true, hosts: [] };
};

const SCP_REMOTE = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)/;

/** The host of a git remote URL (`https://`, `ssh://`, `git@host:path`); null for a path or an ssh alias. */
export const hostOfRemote = (url: string | null): string | null => {
  if (url === null) return null;
  let host: string | undefined;
  if (url.includes("://")) {
    try {
      host = new URL(url).hostname;
    } catch {
      return null;
    }
  } else host = SCP_REMOTE.exec(url)?.[1];
  const name = host?.toLowerCase();
  return name !== undefined && isHostName(name) ? name : null;
};

const read = (projectId: string) => Effect.map(Settings.get(allowedHostsKey(projectId)), (stored) => parseStored(Option.getOrUndefined(stored)));

const withBuiltIn = (stored: Stored, projectPath: string): Effect.Effect<AllowedHosts> =>
  Effect.map(originUrl(projectPath), (url) => {
    const git = hostOfRemote(url);
    return { ...stored, builtIn: git === null ? [...REGISTRY_HOSTS] : [git, ...REGISTRY_HOSTS] };
  });

export const readAllowedHosts = (projectId: string, projectPath: string) =>
  Effect.flatMap(read(projectId), (stored) => withBuiltIn(stored, projectPath));

/** The hosts a turn of the project may reach; undefined while the list is off (any host). */
export const turnAllowedHosts = (projectId: string, projectPath: string) =>
  Effect.gen(function* () {
    const stored = yield* read(projectId);
    return stored.on ? allAllowedHosts(yield* withBuiltIn(stored, projectPath)) : undefined;
  });

/** What `SetAllowedHosts` changes: see its RPC. */
export interface AllowedHostsPatch {
  readonly on?: boolean | undefined;
  readonly value?: string | undefined;
  readonly add?: string | undefined;
}

/** Applies `patch` in one transaction (two windows, or a card's "Allow", never drop each other's host). */
export const writeAllowedHosts = (projectId: string, patch: AllowedHostsPatch) =>
  Effect.gen(function* () {
    const refused = () => Effect.fail(new CardInvalid({ reason: "allowed-hosts" }));
    for (const raw of [patch.value, patch.add]) if (raw !== undefined && allowedHostsIssue(raw) !== null) return yield* refused();
    const sql = yield* SqlClient.SqlClient;
    const next = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* read(projectId);
          const base = patch.value === undefined ? current.hosts : parseAllowedHosts(patch.value);
          const hosts = [...new Set([...base, ...(patch.add === undefined ? [] : parseAllowedHosts(patch.add))])];
          if (hosts.length > ALLOWED_HOSTS_MAX) return null;
          const on = patch.on ?? current.on;
          yield* !on && hosts.length === 0
            ? Settings.remove(allowedHostsKey(projectId))
            : Settings.set(allowedHostsKey(projectId), JSON.stringify({ on, hosts }));
          return { on, hosts };
        }),
      )
      .pipe(Effect.catchTag("SqlError", Effect.die));
    return next === null ? yield* refused() : next;
  });

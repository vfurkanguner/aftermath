import { createPrivateKey } from "node:crypto";
import { networkInterfaces } from "node:os";
import {
  CloudHostFailed,
  type CloudHostStatus,
  CloudBilling,
  type CloudChangeResult,
  type CloudPackageChange,
  type CloudSize,
  CloudUsage,
  type ConnectError,
  type Diagnosis,
  type HostHealth,
  type LocalNetworkState,
  BOARD_PLACEMENT_KEY_PREFIX,
  COLUMN_PLACEMENTS_MAX,
  type ColumnPlacement,
  DEFAULT_COLUMN_PLACEMENT,
  type MachineCapabilities,
  parseProjectPlacement,
  chooseRunner,
  mergeCheckPlacement,
  type PlacementCandidate,
  type PlacementColumn,
  placementStageFor,
  type MergeRunnerChoice,
  type ProjectPlacement,
  projectPlacementText,
  MACHINE_ROUTES,
  type Machine,
  MachineConnectFailed,
  type MachineKind,
  type MachineRoute,
  NotFound,
  parseDirectoryRoute,
  parseServerPairLink,
  REMOTE_DIAL_TIMEOUT_MS,
  type Workspace,
} from "@aftermath/contracts";
import { Effect, Option, Queue, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
import type { AccountClient, CloudHostRow } from "../auth/account-client.js";
import type { Sealer } from "../auth/sealed.js";
import { DialError, dialRoute, type RemoteRoute } from "../remote/dialer.js";
import type { LinkManagerShape } from "../remote/link-manager.js";
import { routesOf, sameRoute } from "../remote/link-manager.js";
import { initiate, NoiseRefused, noisePrologue } from "../remote/noise-duplex.js";
import { noisePubBytes, noiseStaticOf } from "../remote/noise-keys.js";
import { AdmitFailed, admitToHost } from "./admit.js";
import * as Settings from "../db/settings.js";
import type { CapabilitiesProbe } from "./capabilities.js";
import type { CloudGate } from "./cloud-gate.js";
import { diagnose, type NetworkProbe, type Probes } from "./diagnosis.js";
import { makeFailover } from "./failover.js";
import { fingerprintOf } from "./fingerprint.js";
import { healthNotices, measureHealth } from "./health.js";
import { isConnecting, activityOfWorkspace, machineState, type ObservedActivity, problemOf } from "./state.js";
import { belowMinimumVersion, type TeamPolicy } from "@aftermath/contracts";

/*
 * The Machines list (Cloud 2, spec "UX decisions" 1 and 3): this Mac, every machine it is paired
 * with or admitted to (`paired_hosts`: other Macs, cloud hosts, own servers) and the machines the
 * account's directory lists that this Mac has not connected to yet. Each with its honest state
 * (`state.ts`), the route in use and the routes known, health notices and the link's problem.
 *
 * Watching the list holds the links of Macs and own servers (they are always on: knowing their state
 * is worth a connection) but never a cloud host's: a background connection would keep it awake. A
 * cloud host shows what its live link (a window the owner opened) says, else `unknown`/`asleep`.
 */

/** The list is re-read this often while watched (links publish their own changes in between). */
export const MACHINES_POLL_MS = 2000;
/** This Mac's health is measured at most this often. */
const HEALTH_EVERY_MS = 30 * 1000;
/** The account's directory is read at most this often while the list is watched. */
const DIRECTORY_EVERY_MS = 60 * 1000;
/** A machine's last-seen time is written at most this often while it stays online. */
const SEEN_EVERY_MS = 60 * 1000;
const THIS_MAC = "this-mac";

interface PairedRow {
  readonly hostId: string;
  readonly name: string;
  readonly hostPub: string;
  readonly deviceId: string;
  readonly sealed: string;
  readonly lastAddresses: string;
  readonly hostNoisePub: string | null;
  readonly kind: "mac" | "cloud" | "server";
  readonly lastSeenAt: string | null;
}

interface DirectoryEntry {
  readonly hostId: string;
  readonly name: string;
  readonly noisePub: string;
  readonly routes: readonly string[];
}

export interface MachinesDeps {
  readonly sql: SqlClient.SqlClient;
  readonly links: LinkManagerShape;
  readonly sealer: Sealer | undefined;
  readonly dataDir: string;
  /** Cloud 4d: this app's version, sent when it asks a host to admit it (a team's host checks its minimum). */
  readonly appVersion?: string | undefined;
  /** This Mac's name and (once remote access made one) host id. */
  readonly self: Effect.Effect<{ readonly hostId: string | null; readonly name: string }>;
  readonly workspace: () => Stream.Stream<Workspace>;
  readonly localNetwork: Stream.Stream<LocalNetworkState>;
  /** Ends this Mac's pairing with a host and drops what it kept of it (`ForgetHost`). */
  readonly forget: (hostId: string) => Effect.Effect<void>;
  readonly auth: {
    readonly machineHostToken: (hostId: string, nonce: string) => Effect.Effect<string | undefined>;
    readonly directoryMachines: Effect.Effect<readonly DirectoryEntry[] | undefined>;
    readonly removeDirectoryMachine: (hostId: string) => Effect.Effect<boolean | undefined>;
  };
  /** Cloud 3: the control plane's view of cloud hosts (states, wake); absent: none is known. */
  readonly cloud?:
    | {
        readonly gate: CloudGate;
        readonly wake: (hostId: string) => Effect.Effect<CloudHostRow | "no-hours" | "no-package" | undefined>;
        /** Undefined: this Mac is not signed in. */
        readonly create?: (name: string, size?: CloudSize) => Effect.Effect<CloudCallResult<CloudHostRow> | undefined>;
        readonly sleep?: (hostId: string) => Effect.Effect<CloudCallResult<void> | undefined>;
        readonly remove?: (hostId: string) => Effect.Effect<CloudCallResult<void> | undefined>;
        readonly usage?: Effect.Effect<unknown>;
        readonly billing?: (teamId?: string) => Effect.Effect<unknown>;
        readonly billingRequest?: (...args: Parameters<AccountClient["cloudBillingRequest"]>) => Effect.Effect<Awaited<ReturnType<AccountClient["cloudBillingRequest"]>> | undefined>;
        readonly setLimit?: (period: "daily" | "weekly" | "monthly", usd: number | null) => Effect.Effect<CloudCallResult<void> | undefined>;
        /**
         * Cloud 4d: the team's policy, its signature checked (null: none, or it could not be read
         * or checked). Read when a team's host refuses this Mac, to tell an app below the team's
         * minimum version to update.
         */
        readonly teamPolicy?: (teamId: string) => Effect.Effect<TeamPolicy | null>;
      }
    | undefined;
  /** AFT-627: this machine's capabilities (absent: none shown for this Mac). */
  readonly capabilities?: CapabilitiesProbe | undefined;
  readonly now?: () => number;
}

type CloudCallResult<T> = (T extends void ? { readonly ok: true } : { readonly ok: true; readonly host: T }) | { readonly ok: false; readonly status: number; readonly message: string };

/** A control plane refusal as the apps show it. */
const cloudFailure = (r: { readonly status: number; readonly message: string }): CloudHostFailed =>
  new CloudHostFailed({
    reason: r.status === 503 ? "not-set-up" : r.status === 0 || r.status === 401 ? "not-signed-in" : r.status >= 500 ? "provider" : "refused",
    message: r.message !== "" ? r.message : `the account server answered ${r.status}`,
  });

const cloudStatusOf = (row: CloudHostRow | undefined): CloudHostStatus | null =>
  row === undefined ? null : { state: row.state, detail: row.detail, limitsReached: [...row.limitsReached], teamId: row.teamId ?? null, held: row.held ?? null };

const kindsOf = (routes: readonly RemoteRoute[]): MachineRoute[] => MACHINE_ROUTES.filter((k) => routes.some((r) => r.kind === k));

const connectErrorOf = (e: unknown): ConnectError =>
  e instanceof DialError ? (e.reason === "unresolved" ? "not-found" : e.reason === "timeout" ? "timeout" : "refused") : "other";

/** A directory row's direct endpoint (`directoryRouteText`) and the kind it names, if it has one. */
const directEntriesOf = (routes: readonly string[]): { route: RemoteRoute; kind: "cloud" | "server" }[] =>
  routes.flatMap((text) => {
    const parsed = parseDirectoryRoute(text);
    return parsed === undefined ? [] : [{ route: { kind: "direct" as const, address: parsed.address, port: parsed.port }, kind: parsed.kind }];
  });
const directEntryOf = (routes: readonly string[]) => directEntriesOf(routes)[0];
/** Its direct addresses, best first (a cloud host can have a second name). */
const directsOf = (routes: readonly string[]): RemoteRoute[] => directEntriesOf(routes).map((e) => e.route);

const withCapabilities = (c: MachineCapabilities | undefined): { capabilities?: MachineCapabilities } => (c === undefined ? {} : { capabilities: c });

export const makeMachinesService = (deps: MachinesDeps) => {
  const now = deps.now ?? Date.now;
  const withSql = <A, E>(e: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideService(e, SqlClient.SqlClient, deps.sql);

  const readPaired = withSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<PairedRow>`SELECT host_id AS hostId, name, host_pub AS hostPub, device_id AS deviceId, device_key_sealed AS sealed,
        last_addresses AS lastAddresses, host_noise_pub AS hostNoisePub, machine_kind AS kind, last_seen_at AS lastSeenAt
        FROM paired_hosts ORDER BY name`;
    }),
  ).pipe(Effect.orDie);

  // ---- what the list shows besides the rows: this Mac's activity and health, the directory

  let localActivity: ObservedActivity | undefined;
  let localHealth: { value: HostHealth; at: number } | undefined;
  let directory: { rows: readonly DirectoryEntry[]; at: number } | undefined;
  const seenWritten = new Map<string, number>();
  /** AFT-627: what each paired machine last said it can run, kept while its link is down or gone. */
  const lastCapabilities = new Map<string, MachineCapabilities>();
  const localCapabilities = (): MachineCapabilities | undefined => {
    const probe = deps.capabilities;
    if (probe === undefined) return undefined;
    const last = probe.last();
    // The first probe runs in the background: the list shows it from its next read.
    if (last === undefined) void probe.get().catch(() => undefined);
    return last;
  };

  const health = Effect.promise(async () => {
    if (localHealth === undefined || now() - localHealth.at >= HEALTH_EVERY_MS) localHealth = { value: await measureHealth(deps.dataDir), at: now() };
    return localHealth.value;
  });

  const readDirectory = (force: boolean) =>
    Effect.gen(function* () {
      if (!force && directory !== undefined && now() - directory.at < DIRECTORY_EVERY_MS) return directory.rows;
      const rows = yield* deps.auth.directoryMachines;
      directory = { rows: rows ?? directory?.rows ?? [], at: now() };
      return directory.rows;
    });

  const markSeen = (hostId: string) => {
    const last = seenWritten.get(hostId) ?? 0;
    if (now() - last < SEEN_EVERY_MS) return;
    seenWritten.set(hostId, now());
    const at = new Date(now()).toISOString();
    Effect.runFork(withSql(Effect.flatMap(SqlClient.SqlClient, (sql) => sql`UPDATE paired_hosts SET last_seen_at = ${at} WHERE host_id = ${hostId}`)).pipe(Effect.ignore));
  };

  /** A managed host reports its container's id as its name: the control plane's is the one the owner gave it. */
  const nameOf = (row: PairedRow, control: CloudHostRow | undefined): string => {
    const name = control?.name;
    if (name === undefined || name === "" || name === row.name) return row.name;
    Effect.runFork(withSql(Effect.flatMap(SqlClient.SqlClient, (sql) => sql`UPDATE paired_hosts SET name = ${name} WHERE host_id = ${row.hostId}`)).pipe(Effect.ignore));
    return name;
  };

  /** The control plane's view (read at most every 15 s; it never reaches a host). */
  const readCloud = (force: boolean) =>
    deps.cloud === undefined ? Effect.succeed(new Map<string, CloudHostRow>() as ReadonlyMap<string, CloudHostRow>) : Effect.promise(() => deps.cloud!.gate.hosts(force));

  const snapshot: Effect.Effect<Machine[]> = Effect.gen(function* () {
    const self = yield* deps.self;
    const rows = yield* readPaired;
    const dir = yield* readDirectory(false);
    const cloud = yield* readCloud(false);
    const mine: Machine = {
      id: self.hostId ?? THIS_MAC,
      kind: "this-mac",
      name: self.name,
      state: machineState({ kind: "this-mac", link: undefined, activity: localActivity, everSeen: true }),
      route: null,
      routes: [],
      notices: healthNotices(yield* health),
      problem: null,
      lastSeenAt: new Date(now()).toISOString(),
      connected: true,
      ...withCapabilities(localCapabilities()),
    };
    const paired = rows.map((row): Machine => {
      const link = deps.links.existing(row.hostId);
      const linkState = link?.current();
      const online = linkState === "online";
      if (online) markSeen(row.hostId);
      const { routes, learned } = routesOf(row.lastAddresses);
      const via = link?.via();
      const health = link?.health();
      const control = cloud.get(row.hostId);
      const observed = { link: linkState, activity: link?.activity(), dialFailed: link?.dialFailed(), asleep: control !== undefined && control.state !== "running" };
      const said = link?.capabilities();
      if (said !== undefined) lastCapabilities.set(row.hostId, said);
      return {
        id: row.hostId,
        kind: row.kind,
        name: nameOf(row, control),
        state: machineState({ kind: row.kind, ...observed, everSeen: row.lastSeenAt !== null || online }),
        route: online && via !== undefined ? via : null,
        routes: kindsOf([...routes, ...learned]),
        // Cloud 2: what the host itself measured, over its live link (none while it is not online).
        notices: health === undefined ? [] : healthNotices(health),
        ...(health?.agentAuth === undefined ? {} : { agentAuth: health.agentAuth }),
        problem: problemOf(linkState),
        lastSeenAt: online ? new Date(now()).toISOString() : row.lastSeenAt,
        connected: true,
        ...(isConnecting(observed) ? { connecting: true } : {}),
        cloud: cloudStatusOf(control),
        ...withCapabilities(lastCapabilities.get(row.hostId)),
      };
    });
    const known = new Set([self.hostId, ...rows.map((r) => r.hostId)]);
    const shown = new Set([...known, ...dir.map((d) => d.hostId)]);
    // Cloud hosts the control plane lists that have not joined the directory yet (just created, or
    // never signed in): shown with their lifecycle, so a new host appears at once.
    const controlOnly = [...cloud.values()]
      .filter((c) => !shown.has(c.hostId))
      .map(
        (c): Machine => ({
          id: c.hostId,
          kind: "cloud",
          name: c.name,
          state: c.state === "running" ? "unknown" : "asleep",
          route: null,
          routes: ["direct"],
          notices: [],
          problem: null,
          lastSeenAt: null,
          connected: false,
          cloud: cloudStatusOf(c),
        }),
      );
    const listed = dir
      .filter((d) => !known.has(d.hostId))
      .map((d): Machine => {
        const direct = directEntryOf(d.routes);
        const control = cloud.get(d.hostId);
        return {
          id: d.hostId,
          // The route names its kind (`?kind=`); one the control plane lists is a cloud host whatever its route says.
          kind: control !== undefined ? "cloud" : direct === undefined ? "mac" : direct.kind,
          name: control?.name || d.name,
          state: control !== undefined && control.state !== "running" ? "asleep" : "unknown",
          route: null,
          routes: direct === undefined ? ["lan"] : ["direct"],
          notices: [],
          problem: null,
          lastSeenAt: null,
          connected: false,
          cloud: cloudStatusOf(control),
        };
      });
    return [mine, ...paired, ...listed, ...controlOnly];
  });

  /** The machine's name; null: not one of this account's. A cloud host bought a moment ago is not in the list yet, so it is asked for. */
  const nameNow = (machineId: string) =>
    Effect.gen(function* () {
      const listed = (yield* snapshot).find((m) => m.id === machineId);
      return listed?.name ?? (yield* readCloud(true)).get(machineId)?.name ?? null;
    });

  /** The list, at once and on every change; holds the links of Macs and own servers meanwhile. */
  const watch: Stream.Stream<readonly Machine[]> = Stream.callback<readonly Machine[]>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const held = new Map<string, () => void>();
        const acquiring = new Set<string>();
        const unsubscribes = new Map<string, () => void>();
        let last = "";
        let stopped = false;
        const emit = () =>
          Effect.runPromise(
            Effect.gen(function* () {
              const rows = yield* readPaired;
              // Hold Macs and own servers (never a cloud host: it would stay awake).
              for (const row of rows) {
                // Emits overlap (the interval, a link's state change): a host being acquired by one
                // is skipped by the others, so it is acquired, and later released, exactly once.
                if (row.kind === "cloud" || held.has(row.hostId) || acquiring.has(row.hostId)) continue;
                acquiring.add(row.hostId);
                const link = yield* Effect.option(deps.links.link(row.hostId)).pipe(Effect.ensuring(Effect.sync(() => acquiring.delete(row.hostId))));
                if (Option.isNone(link) || stopped) continue;
                held.set(row.hostId, link.value.acquire());
                unsubscribes.set(row.hostId, link.value.subscribe(() => void emit(), () => {
                  held.get(row.hostId)?.();
                  held.delete(row.hostId);
                  unsubscribes.delete(row.hostId);
                }));
              }
              const list = yield* snapshot;
              const text = JSON.stringify(list);
              if (text !== last && !stopped) {
                last = text;
                Queue.offerUnsafe(queue, list);
              }
            }),
          ).catch(() => undefined);
        void emit();
        const timer = setInterval(() => void emit(), MACHINES_POLL_MS);
        return () => {
          stopped = true;
          clearInterval(timer);
          for (const u of unsubscribes.values()) u();
          for (const release of held.values()) release();
        };
      }),
      (stop) => Effect.sync(stop),
    ),
  );

  // ---- connecting (Cloud 2: admission by account, or an own server's pair link)

  const store = (o: { hostId: string; noisePub: string; route: RemoteRoute; others: readonly RemoteRoute[]; admitted: Awaited<ReturnType<typeof admitToHost>> }) =>
    Effect.gen(function* () {
      const sealer = deps.sealer;
      if (sealer === undefined) return yield* Effect.fail(new MachineConnectFailed({ reason: "refused" }));
      const der = o.admitted.deviceKey.export({ format: "der", type: "pkcs8" });
      const sealed = sealer.seal(new Uint8Array(der));
      der.fill(0);
      const at = new Date(now()).toISOString();
      const said = (r: RemoteRoute) => ({ address: r.address, port: r.port, kind: r.kind });
      // Only the one it answered at is proven; the link tries the others when that one fails.
      const addresses = JSON.stringify([said(o.route), ...o.others.map((r) => ({ ...said(r), untrusted: true }))]);
      const kind: MachineKind = o.admitted.machineKind === "cloud" ? "cloud" : o.admitted.machineKind === "mac" ? "mac" : "server";
      const stored = yield* withSql(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO paired_hosts (host_id, name, host_pub, device_id, device_key_sealed, last_addresses, paired_as, paired_at, host_noise_pub, machine_kind, last_seen_at)
            VALUES (${o.hostId}, ${o.admitted.hostName}, ${o.admitted.hostPub}, ${o.admitted.deviceId}, ${sealed}, ${addresses}, 'owner', ${at}, ${o.noisePub}, ${kind}, ${at})
            ON CONFLICT(host_id) DO UPDATE SET name = excluded.name, device_id = excluded.device_id, device_key_sealed = excluded.device_key_sealed,
              last_addresses = excluded.last_addresses, paired_as = excluded.paired_as, paired_at = excluded.paired_at,
              host_noise_pub = excluded.host_noise_pub, machine_kind = excluded.machine_kind, last_seen_at = excluded.last_seen_at
            WHERE paired_hosts.host_pub = excluded.host_pub`;
          const rows = yield* sql<{ deviceId: string }>`SELECT device_id AS deviceId FROM paired_hosts WHERE host_id = ${o.hostId}`;
          return rows[0]?.deviceId === o.admitted.deviceId;
        }),
      ).pipe(Effect.orDie);
      // The host id is pinned to another key here: never overwritten (forget it first).
      if (!stored) return yield* Effect.fail(new MachineConnectFailed({ reason: "identity-changed" }));
    });

  /** True when `hostId` is a team's host whose signed policy sets a minimum this app is below. */
  const updateRequired = (hostId: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const read = deps.cloud?.teamPolicy;
      if (read === undefined || deps.appVersion === undefined) return false;
      const teamId = (yield* readCloud(false)).get(hostId)?.teamId ?? null;
      if (teamId === null) return false;
      const policy = yield* read(teamId);
      return policy !== null && belowMinimumVersion(policy, deps.appVersion);
    });

  const admitAt = (o: { hostId: string; noisePub: string; route: RemoteRoute; others: readonly RemoteRoute[]; claim?: string }) =>
    Effect.gen(function* () {
      const self = yield* deps.self;
      const token = (nonce: string) => Effect.runPromise(deps.auth.machineHostToken(o.hostId, nonce));
      const admitted = yield* Effect.tryPromise({
        try: () => admitToHost({ hostId: o.hostId, hostNoisePub: o.noisePub, route: o.route, token, deviceName: self.name, claim: o.claim, appVersion: deps.appVersion }),
        catch: (e) =>
          new MachineConnectFailed({
            reason: e instanceof AdmitFailed && e.reason === "unreachable" ? "unreachable" : e instanceof AdmitFailed && e.reason === "no-token" ? "not-signed-in" : "refused",
          }),
      }).pipe(
        // Cloud 4d: a team's host refuses an app below the team's minimum version without saying
        // why (the handshake is dropped): the team's signed policy tells this Mac to update.
        Effect.catchTag("MachineConnectFailed", (failed) =>
          failed.reason !== "refused" ? Effect.fail(failed) : updateRequired(o.hostId).pipe(Effect.flatMap((update) => Effect.fail(update ? new MachineConnectFailed({ reason: "update-required" }) : failed))),
        ),
      );
      yield* store({ hostId: o.hostId, noisePub: o.noisePub, route: o.route, others: o.others, admitted });
      directory = undefined;
    });
  /** At the first of its addresses that answers. */
  const admit = ({ routes, ...o }: { hostId: string; noisePub: string; routes: readonly [RemoteRoute, ...RemoteRoute[]]; claim?: string }) => {
    const at = (route: RemoteRoute) => admitAt({ ...o, route, others: routes.filter((r) => r !== route) });
    return routes.slice(1).reduce((tried, route) => tried.pipe(Effect.catchTag("MachineConnectFailed", (e) => (e.reason === "unreachable" ? at(route) : Effect.fail(e)))), at(routes[0]));
  };

  const connect = (machineId: string) =>
    Effect.gen(function* () {
      const rows = yield* readDirectory(true);
      const entry = rows.find((r) => r.hostId === machineId);
      if (entry === undefined) return yield* Effect.fail(new NotFound({ what: "machine", id: machineId }));
      const [route, ...others] = directsOf(entry.routes);
      // A Mac in the directory pairs (the window's "Pair with a Mac"), it is not admitted by account.
      if (route === undefined) return yield* Effect.fail(new MachineConnectFailed({ reason: "unreachable" }));
      // A cloud host that is not awake is not dialed: the person wakes it first.
      const control = (yield* readCloud(true)).get(machineId);
      if (control !== undefined && control.state !== "running") return yield* Effect.fail(new MachineConnectFailed({ reason: "asleep" }));
      const pinned = (yield* readPaired).find((r) => r.hostId === machineId);
      if (pinned?.hostNoisePub != null && pinned.hostNoisePub !== entry.noisePub) return yield* Effect.fail(new MachineConnectFailed({ reason: "identity-changed" }));
      yield* admit({ hostId: entry.hostId, noisePub: entry.noisePub, routes: [route, ...others] });
    });

  /** Cloud 3: a person opened (or retried) a cloud host: the control plane starts it. */
  const wake = (machineId: string) =>
    Effect.gen(function* () {
      if (deps.cloud === undefined) return yield* Effect.fail(new NotFound({ what: "machine", id: machineId }));
      const known = (yield* readCloud(true)).get(machineId);
      if (known === undefined) return yield* Effect.fail(new NotFound({ what: "machine", id: machineId }));
      const woken = yield* deps.cloud.wake(machineId);
      if (woken === undefined) return yield* Effect.fail(new MachineConnectFailed({ reason: "not-signed-in" }));
      if (typeof woken === "string") return yield* Effect.fail(new MachineConnectFailed({ reason: woken }));
      deps.cloud.gate.update(woken);
    });

  /** Whether that is a paired cloud host last seen not running: a link to it would only be waited for. */
  const resting = (machineId: string) =>
    Effect.gen(function* () {
      if (((yield* readCloud(false)).get(machineId)?.state ?? "running") === "running") return false;
      return (yield* readPaired).some((r) => r.hostId === machineId);
    });

  /** Whether the control plane says that host did not start. */
  const wakeFailed = (machineId: string) => Effect.map(readCloud(true), (hosts) => hosts.get(machineId)?.state === "wake_failed");

  /** Cloud 3: one click: a new cloud host for this Mac's account. */
  const createCloud = (name: string, size?: CloudSize) =>
    Effect.gen(function* () {
      const create = deps.cloud?.create;
      const trimmed = name.trim();
      if (trimmed === "" || trimmed.length > 100) return yield* Effect.fail(new CloudHostFailed({ reason: "refused", message: "a name is needed (up to 100 characters)" }));
      if (create === undefined) return yield* Effect.fail(new CloudHostFailed({ reason: "not-set-up", message: "" }));
      const result = yield* create(trimmed, size);
      if (result === undefined) return yield* Effect.fail(new CloudHostFailed({ reason: "not-signed-in", message: "" }));
      if (!result.ok) return yield* Effect.fail(cloudFailure(result));
      deps.cloud!.gate.update(result.host);
      if (result.host.state === "failed") return yield* Effect.fail(new CloudHostFailed({ reason: "provider", message: result.host.detail ?? "the provider failed" }));
      return { machineId: result.host.hostId };
    });

  /** Asks the control plane something about a cloud host it lists (it checks the caller may). */
  const askCloud = (machineId: string, ask: ((hostId: string) => Effect.Effect<CloudCallResult<void> | undefined>) | undefined) =>
    Effect.gen(function* () {
      if (ask === undefined) return yield* Effect.fail(new CloudHostFailed({ reason: "not-set-up", message: "" }));
      if (!(yield* readCloud(true)).has(machineId)) return yield* Effect.fail(new NotFound({ what: "machine", id: machineId }));
      const result = yield* ask(machineId);
      if (result === undefined) return yield* Effect.fail(new CloudHostFailed({ reason: "not-signed-in", message: "" }));
      if (!result.ok) return yield* Effect.fail(cloudFailure(result));
      yield* readCloud(true);
    });

  const sleepCloud = (machineId: string) => askCloud(machineId, deps.cloud?.sleep);

  /** Cloud 3: removes a cloud host and its disk. */
  const removeCloud = (machineId: string) =>
    askCloud(machineId, deps.cloud?.remove).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          directory = undefined;
        }),
      ),
    );

  /**
   * Takes another Mac or an own server off the account and this Mac. The account's row first: when
   * it cannot be deleted nothing changes, else the machine would come back unconnected.
   */
  const remove = (machineId: string) =>
    Effect.gen(function* () {
      const self = yield* deps.self;
      const known = (yield* snapshot).find((m) => m.id === machineId);
      // This Mac leaves by signing out; a cloud host the control plane runs by `removeCloud`.
      if (known === undefined || machineId === self.hostId || known.kind === "this-mac" || known.cloud != null) {
        return yield* Effect.fail(new NotFound({ what: "machine", id: machineId }));
      }
      if ((yield* deps.auth.removeDirectoryMachine(machineId)) === false) return yield* Effect.fail(new MachineConnectFailed({ reason: "unreachable" }));
      if (known.connected) yield* deps.forget(machineId);
      directory = undefined;
    });

  /** Cloud 3: this month's usage and the limits (null: not signed in, not set up, unreadable). */
  const cloudUsage = Effect.gen(function* () {
    const read = deps.cloud?.usage;
    if (read === undefined) return null;
    return Option.getOrNull(Schema.decodeUnknownOption(CloudUsage)(yield* read));
  });

  /** The cloud packages and what is sold (null: not signed in, not set up, an older control plane). */
  const cloudBilling = (teamId?: string) =>
    Effect.gen(function* () {
      const read = deps.cloud?.billing;
      if (read === undefined) return null;
      return Option.getOrNull(Schema.decodeUnknownOption(CloudBilling)(yield* read(teamId)));
    });

  const billingRequest = (...args: Parameters<AccountClient["cloudBillingRequest"]>) =>
    Effect.gen(function* () {
      const ask = deps.cloud?.billingRequest;
      if (ask === undefined) return yield* Effect.fail(new CloudHostFailed({ reason: "not-set-up", message: "" }));
      const result = yield* ask(...args);
      if (result === undefined) return yield* Effect.fail(new CloudHostFailed({ reason: "not-signed-in", message: "" }));
      if (!result.ok) return yield* Effect.fail(cloudFailure(result));
      return result.body;
    });
  /** Only a web page is ever opened in the browser. */
  const pageOf = (url: unknown): string | null => (typeof url === "string" && /^https:\/\//.test(url) ? url : null);

  /** A payment page for a package. */
  const buyCloudPackage = (bought: { readonly size: CloudSize; readonly autoAdd: boolean; readonly name?: string | undefined; readonly hostId?: string | undefined; readonly teamId?: string | undefined }) =>
    Effect.gen(function* () {
      const answer = yield* billingRequest("POST", "buy", bought);
      const url = pageOf(answer.url);
      if (url === null || typeof answer.purchase !== "string") return yield* Effect.fail(new CloudHostFailed({ reason: "provider", message: "The payment page did not open. You haven't paid anything." }));
      return { url, purchase: answer.purchase };
    });

  /** One change to a package; what is left to do in the browser comes back as `url`. */
  const changeCloudPackage = (packageId: string, change: CloudPackageChange): Effect.Effect<CloudChangeResult, CloudHostFailed> =>
    Effect.gen(function* () {
      const { kind, ...what } = change;
      const answer = yield* billingRequest(kind === "auto" ? "PUT" : "POST", kind === "size" ? "change" : kind, { packageId, ...what });
      if (kind === "card") return { outcome: "action" as const, url: pageOf(answer.url) };
      const outcome = answer.outcome === "pending" || answer.outcome === "action" || answer.outcome === "declined" ? answer.outcome : ("paid" as const);
      const paying = (answer.package as { paying?: { url?: unknown } | null } | undefined)?.paying;
      return { outcome, url: outcome === "action" ? pageOf(paying?.url) : null };
    });

  /** Cloud 3: sets or removes one of this account's spend limits. */
  const setCloudLimit = (period: "daily" | "weekly" | "monthly", usd: number | null) =>
    Effect.gen(function* () {
      const set = deps.cloud?.setLimit;
      if (set === undefined) return yield* Effect.fail(new CloudHostFailed({ reason: "not-set-up", message: "" }));
      if (usd !== null && (!Number.isFinite(usd) || usd < 0)) return yield* Effect.fail(new CloudHostFailed({ reason: "refused", message: "a limit is a positive amount" }));
      const result = yield* set(period, usd);
      if (result === undefined) return yield* Effect.fail(new CloudHostFailed({ reason: "not-signed-in", message: "" }));
      if (!result.ok) return yield* Effect.fail(cloudFailure(result));
    });

  const addServer = (text: string) =>
    Effect.gen(function* () {
      const link = parseServerPairLink(text);
      if (link === undefined) return yield* Effect.fail(new MachineConnectFailed({ reason: "invalid-link" }));
      yield* admit({ hostId: link.hostId, noisePub: link.noisePub, routes: [{ kind: "direct", address: link.address, port: link.port }], claim: link.code });
      return { machineId: link.hostId };
    });

  // ---- the staged check

  const online = (): boolean =>
    Object.values(networkInterfaces()).some((list) => (list ?? []).some((i) => !i.internal && (i.family === "IPv4" || i.family === "IPv6")));

  const firstLocalNetwork = deps.localNetwork.pipe(
    Stream.runHead,
    Effect.timeoutOption(500),
    Effect.map((o) => (Option.isSome(o) && Option.isSome(o.value) ? o.value.value : undefined)),
    Effect.orElseSucceed(() => undefined),
  );

  const diagnoseMachine = (machineId: string) =>
    Effect.gen(function* () {
      const at = new Date(now()).toISOString();
      const row = (yield* readPaired).find((r) => r.hostId === machineId);
      const entry = row === undefined ? (yield* readDirectory(true)).find((d) => d.hostId === machineId) : directory?.rows.find((d) => d.hostId === machineId);
      if (row === undefined && entry === undefined) return yield* Effect.fail(new NotFound({ what: "machine", id: machineId }));
      // Saved and new fingerprints: the directory names another static than the one pinned here.
      const identity =
        row?.hostNoisePub != null && entry !== undefined && entry.noisePub !== row.hostNoisePub
          ? { saved: fingerprintOf(row.hostNoisePub), fresh: fingerprintOf(entry.noisePub) }
          : null;
      const known = row === undefined ? [] : (({ routes, learned }) => [...routes, ...learned])(routesOf(row.lastAddresses));
      const fromDirectory = entry === undefined ? [] : directsOf(entry.routes);
      const candidates = makeFailover(now).order([...fromDirectory, ...known.filter((r) => !fromDirectory.some((d) => sameRoute(d, r)))]);
      const localNetwork = yield* firstLocalNetwork;
      // Network: the first route that opens, else what the first one said. A cloud host that is not
      // awake is not dialed (the check says so and how to wake it).
      const control = (yield* readCloud(true)).get(machineId);
      let network: NetworkProbe = control !== undefined && control.state !== "running" ? { asleep: control.state, detail: control.detail } : "no-route-known";
      let opened: { route: RemoteRoute; socket: import("node:stream").Duplex } | undefined;
      for (const route of network === "no-route-known" ? candidates : []) {
        const result = yield* Effect.promise(() =>
          dialRoute(route).then(
            (socket) => ({ socket }) as const,
            (e: unknown) => ({ error: connectErrorOf(e) }) as const,
          ),
        );
        const target = `${route.address}:${route.port}`;
        if ("socket" in result) {
          network = { route: route.kind, target, result: "ok" };
          opened = { route, socket: result.socket };
          break;
        }
        if (network === "no-route-known") network = { route: route.kind, target, result: result.error };
      }
      // Host: the handshake against the saved static (and this Mac's key for it).
      let host: Probes["host"] = "no-answer";
      if (identity !== null) host = "identity-changed";
      else if (opened !== undefined && row?.hostNoisePub != null && deps.sealer !== undefined) {
        const rs = noisePubBytes(row.hostNoisePub);
        const key = yield* Effect.try(() => createPrivateKey({ key: Buffer.from(deps.sealer!.open(row.sealed)), format: "der", type: "pkcs8" })).pipe(Effect.option);
        if (rs !== undefined && Option.isSome(key)) {
          const socket = opened.socket;
          host = yield* Effect.promise(() =>
            initiate(socket, { prologue: noisePrologue(row.hostId), s: noiseStaticOf(key.value), rs, timeoutMs: REMOTE_DIAL_TIMEOUT_MS }).then(
              (d) => {
                d.destroy();
                return "ok" as const;
              },
              // A dropped handshake: the host does not know this Mac's key (removed, or the host was reset).
              (e: unknown) => (e instanceof NoiseRefused ? ("refused" as const) : ("no-answer" as const)),
            ),
          );
        }
      } else if (opened !== undefined && row === undefined) host = "not-connected"; // listed, never admitted here
      opened?.socket.destroy();
      // Aftermath: the link's own answer (version, removal, clocks).
      let aftermath: Probes["aftermath"] = "no-answer";
      if (host === "ok") {
        const link = yield* Effect.option(deps.links.link(machineId));
        if (Option.isSome(link)) {
          const release = link.value.acquire();
          const state = yield* Effect.promise(() => link.value.settled(REMOTE_DIAL_TIMEOUT_MS * 2));
          release();
          aftermath =
            state === "online" ? "ok" : state === "version-mismatch" || state === "removed" || state === "host-signed-out" || state === "clock-skew" ? state : "no-answer";
        }
      }
      const probes: Probes = { device: { online: online(), localNetwork }, network, host, aftermath };
      return { machineId, at, stages: diagnose(probes), identity } satisfies Diagnosis;
    });

  // ---- runner machines (AFT-627)

  /** Probes a machine's capabilities again: this Mac's now, another's over its live link. */
  const refreshCapabilities = (machineId: string) =>
    Effect.gen(function* () {
      const self = yield* deps.self;
      if (machineId === THIS_MAC || machineId === self.hostId) {
        if (deps.capabilities !== undefined) yield* Effect.promise(() => deps.capabilities!.refresh().catch(() => undefined));
        return;
      }
      if (!(yield* readPaired).some((r) => r.hostId === machineId)) return yield* Effect.fail(new NotFound({ what: "machine", id: machineId }));
      deps.links.existing(machineId)?.refreshCapabilities();
    });

  const requireProject = (projectId: string) =>
    withSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ found: number }>`SELECT 1 AS found FROM projects WHERE id = ${projectId}`;
        return rows.length > 0;
      }),
    ).pipe(
      Effect.orDie,
      Effect.flatMap((found) => (found ? Effect.void : Effect.fail(new NotFound({ what: "project", id: projectId })))),
    );

  const placementKey = (projectId: string) => `${BOARD_PLACEMENT_KEY_PREFIX}.${projectId}`;

  /** A project's placement per column (the default: this Mac for every column). */
  const placement = (projectId: string): Effect.Effect<ProjectPlacement, NotFound> =>
    requireProject(projectId).pipe(
      Effect.andThen(withSql(Settings.get(placementKey(projectId))).pipe(Effect.orDie)),
      Effect.map((raw) => parseProjectPlacement(projectId, Option.getOrUndefined(raw))),
    );

  const sanitizePlacement = (next: ColumnPlacement): ColumnPlacement => ({
    scope: next.scope,
    machineIds: next.scope === "chosen" ? [...new Set(next.machineIds)] : [],
    os: [...new Set(next.os)],
    needs: [...new Set(next.needs)],
  });

  /** Sets one column's placement (`chosen` keeps its machine ids, any other scope drops them). */
  const setPlacement = (projectId: string, column: PlacementColumn, next: ColumnPlacement) =>
    Effect.gen(function* () {
      const current = yield* placement(projectId);
      const updated: ProjectPlacement = { ...current, [column]: sanitizePlacement(next) };
      yield* withSql(Settings.set(placementKey(projectId), projectPlacementText(updated))).pipe(Effect.orDie);
      return updated;
    });

  const FORBIDDEN_COLUMN_KEYS = new Set(["__proto__", "constructor", "prototype", "backlog", "todo", "done"]);

  /** Sets a board column's placement by column id (built-in stage or custom column override; null clears override). */
  const setColumnPlacement = (projectId: string, columnId: string, next: ColumnPlacement | null) =>
    Effect.gen(function* () {
      const key = columnId.trim();
      const stage = placementStageFor(key);
      if (stage !== null) {
        return yield* setPlacement(projectId, stage, next ?? DEFAULT_COLUMN_PLACEMENT);
      }
      const current = yield* placement(projectId);
      if (key === "" || FORBIDDEN_COLUMN_KEYS.has(key)) return current;
      const entries = Object.entries(current.columns ?? {}).filter(([k]) => k !== key);
      if (next !== null) {
        // Keep the newest override within `COLUMN_PLACEMENTS_MAX` instead of silently truncating it.
        while (entries.length >= COLUMN_PLACEMENTS_MAX) entries.shift();
        entries.push([key, sanitizePlacement(next)]);
      }
      const columns = Object.fromEntries(entries);
      const { columns: _old, ...base } = current;
      const updated: ProjectPlacement = Object.keys(columns).length === 0 ? base : { ...base, columns };
      yield* withSql(Settings.set(placementKey(projectId), projectPlacementText(updated))).pipe(Effect.orDie);
      return parseProjectPlacement(projectId, projectPlacementText(updated));
    });

  /** AFT-629: places one merge check on its own (null: it follows the Merge column again). */
  const setMergeCheckPlacement = (projectId: string, check: string, next: ColumnPlacement | null) =>
    Effect.gen(function* () {
      const current = yield* placement(projectId);
      const key = check.trim();
      const rest = Object.fromEntries(Object.entries(current.mergeChecks ?? {}).filter(([k]) => k !== key));
      const placed =
        next === null || key === ""
          ? rest
          : {
              ...rest,
              [key]: {
                scope: next.scope,
                machineIds: next.scope === "chosen" ? [...new Set(next.machineIds)] : [],
                os: [...new Set(next.os)],
                needs: [...new Set(next.needs)],
              } satisfies ColumnPlacement,
            };
      const { mergeChecks: _old, ...base } = current;
      const updated: ProjectPlacement = Object.keys(placed).length === 0 ? base : { ...base, mergeChecks: placed };
      yield* withSql(Settings.set(placementKey(projectId), projectPlacementText(updated))).pipe(Effect.orDie);
      return parseProjectPlacement(projectId, projectPlacementText(updated));
    });

  /** AFT-629: every machine as the runner matcher sees it (this Mac, and each paired one this Mac connected to). */
  const runnerCandidates: Effect.Effect<PlacementCandidate[]> = snapshot.pipe(
    Effect.map((machines) =>
      machines
        .filter((m) => m.connected)
        .map(
          (m): PlacementCandidate => ({
            id: m.id,
            name: m.name,
            isThisMac: m.kind === "this-mac",
            reachable: m.kind === "this-mac" || m.route !== null,
            capabilities: m.capabilities,
          }),
        ),
    ),
    Effect.orElseSucceed((): PlacementCandidate[] => []),
  );

  /**
   * AFT-629: where one merge check (its `merge.checks` entry) runs now. The default placement (this
   * Mac, nothing required) never reads the machines; a project whose placement cannot be read runs
   * its checks on this Mac, as before.
   */
  const mergeRunnerFor = (projectId: string, configured: string): Effect.Effect<MergeRunnerChoice> =>
    placement(projectId).pipe(
      Effect.map((p) => mergeCheckPlacement(p, configured)),
      Effect.flatMap((p) =>
        p.scope === "this-mac" && p.os.length === 0 && p.needs.length === 0
          ? Effect.succeed<MergeRunnerChoice>({ kind: "this-mac" })
          : runnerCandidates.pipe(Effect.map((machines) => chooseRunner(p, machines))),
      ),
      Effect.orElseSucceed((): MergeRunnerChoice => ({ kind: "this-mac" })),
    );

  /** Whether `hostId` is still a paired machine here (SSH hosts: a forgotten one is not re-tunnelled). */
  const isPaired = (hostId: string): Promise<boolean> => Effect.runPromise(readPaired.pipe(Effect.map((rows) => rows.some((r) => r.hostId === hostId))));

  return { isPaired, watch, snapshot, nameNow, connect, wake, resting, wakeFailed, createCloud, sleepCloud, removeCloud, remove, cloudUsage, cloudBilling, buyCloudPackage, changeCloudPackage, setCloudLimit, addServer, diagnose: diagnoseMachine, health, refreshCapabilities, placement, setPlacement, setColumnPlacement, setMergeCheckPlacement, runnerCandidates, mergeRunnerFor, workspace: deps.workspace, setLocalActivity: (a: ObservedActivity) => (localActivity = a), localActivity: () => localActivity };
};

export type MachinesService = ReturnType<typeof makeMachinesService>;

/** Keeps this Mac's own activity current (its workspace stream), for the list's first row; `seen` is given each view too. */
export const followLocalActivity = (service: MachinesService, seen?: (view: unknown) => void) =>
  Stream.runForEach(service.workspace(), (w) =>
    Effect.sync(() => {
      service.setLocalActivity(activityOfWorkspace(w));
      seen?.(w);
    }),
  );

import { createPrivateKey, type KeyObject, randomBytes, sign } from "node:crypto";
import { Agent, type ClientRequestArgs, request as httpRequest } from "node:http";
import type { Duplex } from "node:stream";
import {
  HEADER_DEVICE,
  HEADER_NONCE,
  HEADER_REFUSAL,
  HEADER_SIG,
  HEADER_TS,
  LINK_BONJOUR_WAIT_MS,
  LINK_DEAD_AFTER_MS,
  LINK_LAST_ADDRESSES_MAX,
  LINK_RESET_HINT_AFTER_DIALS,
  LINK_PING_MS,
  NOISE_KEY_PATH,
  NotFound,
  RECONNECT_BACKOFF_MS,
  RECONNECT_JITTER,
  REFUSAL_UNPAIRED,
  REMOTE_CLOSE,
  REMOTE_DIAL_TIMEOUT_MS,
  REMOTE_DISCOVERY_MS,
  REMOTE_HOST_ID_PATTERN,
  REMOTE_HTTP_SOCKETS_MAX,
  REMOTE_LINK_FINAL_STATES,
  REMOTE_LINK_LINGER_MS,
  REMOTE_NONCE_BITS,
  REMOTE_WS_MAX_PAYLOAD_BYTES,
  type RemoteLink,
  type RemoteLinkHint,
  type RemoteLinkState,
  type HostHealth,
  type MachineCapabilities,
  CAPABILITIES_REFRESH_MS,
  AGENT_AUTH_METHODS,
  AGENT_SIGN_IN_STATES,
  type AgentAuthSummary,
  API_KEY_PROVIDERS,
  type RouteKind,
  RPC_PATH,
  UNPAIR_PATH,
  UNPAIR_TIMEOUT_MS,
} from "@aftermath/contracts";
import { existsSync } from "node:fs";
import { Cause, Context, Effect, Exit, Layer, Option, Queue, Stream } from "effect";
import { SqlClient } from "effect/sql";
import WebSocket from "ws";
import type { Sealer } from "../auth/sealed.js";
import { DialError, type RemoteRoute, type RemoteDialerShape, relayRouteOf } from "./dialer.js";
import { initiate, NoiseRefused, noisePrologue } from "./noise-duplex.js";
import { noisePubBytes, noiseStaticOf, signBinding, verifyHostBinding } from "./noise-keys.js";
import { routeKindOf } from "./tailscale.js";
import { isDirectPath } from "./direct/punch.js";
import { ClockSkew, IdentityChanged, pinKeyOf, provenConnection } from "./host-proof.js";
import { makeFailover } from "../machines/failover.js";
import { activityOfWorkspace, type ObservedActivity } from "../machines/state.js";
import { BACKGROUND_CALL } from "./remote-stats.js";
import { canonicalRequest } from "./signing.js";
import * as settingsDb from "../db/settings.js";

/**
 * Remote final wave I1: set (to the sign-out's ISO time) before a sign-out unpairs this Mac, cleared
 * once every host paired before then is unpaired and its pin and device key deleted. While set, the
 * unpairing is retried at boot and at each sign-in, and no such host is linked.
 */
export const UNPAIR_PENDING_KEY = "remote.unpairAllPending";

/*
 * The client's link to each paired host (remote-access spec, "The client: proxy, windows and UI").
 * One link per host, alive while something holds it (a window's link stream, a proxied socket) and
 * `REMOTE_LINK_LINGER_MS` after; a link nobody ever held stops after the linger too, dropping its
 * opened device key. It:
 *
 * - opens connections through `host-proof.ts` (the pinned key proven first, on every connection);
 * - holds one signed control socket (`/rpc`) and compares `GetAppInfo`'s version with its own;
 * - publishes `RemoteLinkState`.
 *
 * Only explicit answers are final (fix round 1, I1/I2b): `identity-changed` when this host id
 * answered with a failing proof; `removed` on close 4001/4004 or a 401 carrying
 * `Aftermath-Refusal: unpaired` (the host drew it with this device's own, ended key);
 * `host-signed-out` on 4002; `identity-changed` on 4003; `version-mismatch`. A bare 401 (a socket
 * cap, a database hiccup), a rate-limited or foreign `/hello`, a refused dial: `reconnecting`, with
 * backoff, forever.
 *
 * Resilience (Task 8):
 * - dial order: each control dial asks Bonjour afresh and tries its address first, then the last
 *   good addresses (spec: "the Bonjour address first, then the last known addresses"); a proxied
 *   socket, which follows a control socket that is up, tries the last good addresses first;
 * - a failing proof is final only at a trusted address (`host-proof.ts`: the pairing's address and
 *   every address that has passed the proof since), so a spoofed advert can never end the link;
 * - Tailscale spec: once online, the control socket asks `GetHostRoutes` and keeps the answer as
 *   **learned** tailnet routes (stored with `learned: true`); they are dialed after Bonjour and the
 *   last good addresses, pass the same host proof, and are not trusted until proven there. The
 *   link's `via` is the kind of route its online control socket runs over (the window's chip);
 * - the control socket pings every `LINK_PING_MS`; nothing from the host for `LINK_DEAD_AFTER_MS`
 *   ends it (a host that froze or vanished without a FIN) and the link redials; every proxied socket
 *   of a link that drops is ended too (`onDown`), so its window reconnects and resumes;
 * - a stopped link ends its `watch` streams however it stops (Task 7 M5): a window watching a link
 *   that a re-pair replaced subscribes again and sees the new one.
 */

const B64URL = "base64url";
const NONCE_BYTES = REMOTE_NONCE_BITS / 8;
const HTTP_UNAUTHORIZED = 401;
/** The host said this device was ended (`401` + `Aftermath-Refusal: unpaired`) before any socket: `removed`. */
class Unpaired extends Error {}
const APP_INFO_REQUEST_ID = "1";
/** The control socket's workspace subscription (fix round 1, I1): the host's threads, as this account may see them. */
const WORKSPACE_REQUEST_ID = "2";
/** Tailscale spec: the host's tailnet routes, asked once per online control socket. */
const HOST_ROUTES_REQUEST_ID = "3";
/** Cloud 2: the host's memory, disk and load (`GetHostHealth`), asked when online and every `LINK_HEALTH_MS`. */
const HOST_HEALTH_REQUEST_ID = "4";
export const LINK_HEALTH_MS = 30 * 1000;
const LINK_WAKING_MS = 1000;
/** AFT-627: what the host can run (`GetHostCapabilities`), asked when online and every `CAPABILITIES_REFRESH_MS`. */
const HOST_CAPABILITIES_REQUEST_ID = "5";
/** `HostLink.request`'s ids count up from here. */
const FIRST_ASKED_ID = 1_000;

/** A `GetHostCapabilities` answer, checked loosely (an older host answers an error: none). */
export const capabilitiesOf = (value: unknown): MachineCapabilities | undefined => {
  const v = value as Partial<Record<keyof MachineCapabilities, unknown>> | null;
  if (v === null || typeof v !== "object") return undefined;
  const str = (x: unknown): x is string => typeof x === "string";
  const strOrNull = (x: unknown): string | null => (str(x) ? x.slice(0, 200) : null);
  const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0;
  if (!str(v.os) || !str(v.arch) || !num(v.cores) || !num(v.memTotal) || !str(v.probedAt)) return undefined;
  const slots = v.testSlots as { total?: unknown; free?: unknown } | null | undefined;
  const managers = Array.isArray(v.packageManagers) ? v.packageManagers : [];
  return {
    os: v.os.slice(0, 40),
    arch: v.arch.slice(0, 40),
    osVersion: strOrNull(v.osVersion),
    cpuModel: strOrNull(v.cpuModel),
    cores: v.cores,
    memTotal: v.memTotal,
    testSlots: slots !== null && typeof slots === "object" && num(slots.total) && num(slots.free) ? { total: slots.total, free: slots.free } : null,
    xcode: strOrNull(v.xcode),
    simulators: num(v.simulators) ? v.simulators : null,
    docker: strOrNull(v.docker),
    display: v.display === true,
    node: strOrNull(v.node),
    packageManagers: managers
      .filter((m): m is { name: string; version: unknown } => m !== null && typeof m === "object" && str((m as { name?: unknown }).name))
      .slice(0, 16)
      .map((m) => ({ name: m.name.slice(0, 40), version: strOrNull(m.version) })),
    services: (Array.isArray(v.services) ? v.services : []).filter(str).slice(0, 32).map((x) => x.slice(0, 40)),
    probedAt: v.probedAt.slice(0, 40),
  };
};

/** A `GetHostHealth` answer, checked (an older host answers an error: no health). */
export const healthOf = (value: unknown): HostHealth | undefined => {
  const v = value as Partial<Record<keyof HostHealth, unknown>> | null;
  const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0;
  const numOrNull = (x: unknown): x is number | null => x === null || num(x);
  if (v === null || typeof v !== "object") return undefined;
  if (!num(v.memTotal) || !num(v.memFree) || !numOrNull(v.diskFree) || !numOrNull(v.diskTotal) || !num(v.load1) || !num(v.cores)) return undefined;
  const agentAuth = agentAuthOf(v.agentAuth);
  return {
    memTotal: v.memTotal,
    memFree: v.memFree,
    diskFree: v.diskFree,
    diskTotal: v.diskTotal,
    load1: v.load1,
    cores: v.cores,
    ...(agentAuth === undefined ? {} : { agentAuth }),
  };
};

/** A host's agent sign-in summary, checked (anything malformed or missing: none). */
const agentAuthOf = (value: unknown): AgentAuthSummary | undefined => {
  if (value === null || typeof value !== "object") return undefined;
  const a = value as Record<string, unknown>;
  const method = a.method === null || (AGENT_AUTH_METHODS as ReadonlyArray<unknown>).includes(a.method) ? (a.method as AgentAuthSummary["method"]) : undefined;
  const provider = a.provider === null || (API_KEY_PROVIDERS as ReadonlyArray<unknown>).includes(a.provider) ? (a.provider as AgentAuthSummary["provider"]) : undefined;
  const state = (AGENT_SIGN_IN_STATES as ReadonlyArray<unknown>).includes(a.state) ? (a.state as AgentAuthSummary["state"]) : undefined;
  const fix = a.fix === null ? null : typeof a.fix === "string" ? a.fix.slice(0, 300) : undefined;
  if (method === undefined || provider === undefined || state === undefined || fix === undefined) return undefined;
  return { method, provider, state, fix };
};
const PORT_MAX = 65535;
const ADDRESS_MAX = 255;

/**
 * A thread on an open host that needs this Mac's user (fix round 1, I1; spec: "The client notifies
 * for its open remote host's threads"): it asks for an approval, or its turn finished.
 */
export interface HostActivity {
  readonly hostId: string;
  readonly hostName: string;
  readonly kind: "approval" | "turn-finished";
  readonly threadId: string;
  readonly title: string;
  readonly projectName: string;
}

type WorkspaceView = {
  readonly projects?: readonly { readonly project?: { readonly name?: unknown }; readonly threads?: readonly { readonly id?: unknown; readonly title?: unknown; readonly status?: unknown }[] }[];
};
const NORMAL_CLOSE = 1000;

interface PairingRow {
  /** Stored addresses that answered for another host (`routesOf`). */
  readonly untrusted: ReadonlySet<string>;
  readonly hostId: string;
  readonly name: string;
  readonly hostPub: string;
  readonly deviceId: string;
  readonly sealed: string;
  /** Noise spec: the host's static (base64url) from `/noise-key`; null until registered. */
  readonly hostNoisePub: string | null;
  readonly routes: readonly RemoteRoute[];
  /** Tailscale spec: the tailnet routes the host handed over (`GetHostRoutes`), dialed last. */
  readonly learned: readonly RemoteRoute[];
}

/**
 * `last_addresses`: `[{address, port, kind?, untrusted?: true, learned?: true}]` (a pairing stores
 * where it reached the host). `kind` is the route's (absent in rows written before Tailscale: derived
 * from the address); `learned` marks a tailnet route the host handed over (Tailscale spec), kept
 * apart from the last good addresses. `untrusted` marks an address that answered for another host (Task 8 fix round 2, N1): it
 * is still dialed, but a failing proof there is never final, across link re-creation and restarts,
 * until this host proves itself there again.
 */
export const routesOf = (text: string): { routes: RemoteRoute[]; learned: RemoteRoute[]; untrusted: Set<string> } => {
  const untrusted = new Set<string>();
  const routes: RemoteRoute[] = [];
  const learned: RemoteRoute[] = [];
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return { routes, learned, untrusted };
    for (const x of parsed) {
      const r = x as { address?: unknown; port?: unknown; kind?: unknown; untrusted?: unknown; learned?: unknown };
      if (typeof r.address !== "string" || typeof r.port !== "number" || !Number.isInteger(r.port)) continue;
      const kind = r.kind === "tailnet" || r.kind === "lan" || r.kind === "direct" ? r.kind : routeKindOf(r.address);
      const route: RemoteRoute = { kind, address: r.address, port: r.port };
      if (r.learned === true) {
        learned.push(route);
        continue;
      }
      if (r.untrusted === true) untrusted.add(routeKey(route));
      routes.push(route);
    }
    return { routes, learned, untrusted };
  } catch {
    return { routes: [], learned: [], untrusted };
  }
};

/** What `persistRoute` stores: the last good addresses (with their trust), then the learned routes. */
export const routesText = (routes: readonly RemoteRoute[], trusted: (r: RemoteRoute) => boolean, learned: readonly RemoteRoute[]): string =>
  JSON.stringify([
    ...routes.map((r) => ({ address: r.address, port: r.port, kind: r.kind, ...(trusted(r) ? {} : { untrusted: true }) })),
    ...learned.map((r) => ({ address: r.address, port: r.port, kind: r.kind, learned: true })),
  ]);

/** A `GetHostRoutes` answer's tailnet routes (anything malformed is dropped). */
export const learnedOf = (value: unknown): RemoteRoute[] =>
  Array.isArray(value)
    ? value.flatMap((x): RemoteRoute[] => {
        const r = x as { kind?: unknown; address?: unknown; port?: unknown };
        if (r.kind !== "tailnet" || typeof r.address !== "string" || r.address === "" || r.address.length > ADDRESS_MAX) return [];
        if (typeof r.port !== "number" || !Number.isInteger(r.port) || r.port < 1 || r.port > PORT_MAX) return [];
        return [{ kind: "tailnet", address: r.address, port: r.port }];
      })
    : [];

export const sameRoute = (a: RemoteRoute, b: RemoteRoute): boolean => a.address === b.address && a.port === b.port;
const routeKey = (r: RemoteRoute): string => `${r.address}|${r.port}`;
/** Each list in turn, skipping what an earlier one already holds. */
export const mergeRoutes = (...lists: readonly (readonly RemoteRoute[])[]): RemoteRoute[] => {
  const out: RemoteRoute[] = [];
  for (const list of lists) for (const r of list) if (!out.some((x) => sameRoute(x, r))) out.push(r);
  return out;
};
const bracket = (address: string): string => (address.includes(":") ? `[${address}]` : address);

export interface LinkStreamEvents {
  readonly chunk: (values: ReadonlyArray<unknown>) => Promise<void>;
  readonly exit: (exit: unknown) => void;
  readonly fail: (e: Error) => void;
}

export interface HostLink {
  readonly hostId: string;
  readonly hostName: string;
  readonly current: () => RemoteLinkState;
  /** Something holds the link now (a window or a proxied socket). */
  readonly held: () => boolean;
  /** Resolves with the state once it is `online` or final, or after `ms` with whatever it is. */
  readonly settled: (ms: number) => Promise<RemoteLinkState>;
  /** A new connection to the host, proven first, to the proven literal address; the caller signs what it sends. */
  readonly verifiedSocket: () => Promise<{ readonly socket: Duplex; readonly route: RemoteRoute }>;
  /** The four `Aftermath-*` headers for one request, signed with this Mac's device key. */
  readonly signedHeaders: (method: string, pathAndQuery: string) => Record<string, string>;
  /** Keep-alive HTTP connections to the host, each proven before use. */
  readonly agent: Agent;
  /** Keeps the link up until the returned (idempotent) release runs. */
  readonly acquire: () => () => void;
  /** Every state change; `onEnd` runs once when the link stops (for any reason). */
  readonly subscribe: (listener: (link: RemoteLink) => void, onEnd?: () => void) => () => void;
  /** Runs each time an online control socket goes down (closed, refused, or dead after `LINK_DEAD_AFTER_MS`). */
  readonly onDown: (listener: () => void) => () => void;
  /**
   * Cloud 2 (Machines): the route kind the online control socket runs over, the host's workspace as
   * last seen on it (running and waiting threads; undefined until a view arrived on this connection),
   * and the routes failing now (`kind|address|port`).
   */
  readonly via: () => RouteKind | undefined;
  /** What a window shows of it now: every published value has this shape. */
  readonly view: () => RemoteLink;
  readonly activity: () => ObservedActivity | undefined;
  /**
   * One RPC on the online control socket, its payload as the wire has it: the host's exit, encoded.
   * Rejects when the link is not online, or goes down before the answer. `background`: asked by the
   * app itself, no sign of a person using the host.
   */
  readonly request: (tag: string, payload: unknown, background?: boolean) => Promise<unknown>;
  /**
   * One streaming RPC on it: each chunk is acked once `chunk` has settled, so a slow reader holds the
   * host back. Ends with `exit` (the host's, encoded) or `fail`. The returned stop (idempotent) says
   * nothing more. It is no sign of a person using the host.
   */
  readonly stream: (tag: string, payload: unknown, on: LinkStreamEvents) => () => void;
  /** The host's health as last answered on the online control socket; undefined otherwise. */
  readonly health: () => HostHealth | undefined;
  /** AFT-627: what the host last said it can run (kept while it is offline); undefined: never said. */
  readonly capabilities: () => MachineCapabilities | undefined;
  /** AFT-627: asks the host again now (no-op while it is not online). */
  readonly refreshCapabilities: () => void;
  readonly failingRoutes: () => ReadonlySet<string>;
  /** The last dial did not come online (a link that never did stays `connecting` through all of them). */
  readonly dialFailed: () => boolean;
  /** "Try now" in the host's window: dials at once instead of waiting out the backoff (no-op while online or ended). */
  readonly dialNow: () => void;
}

type ManagedLink = HostLink & { readonly stop: (finalState?: RemoteLinkState) => void; readonly row: PairingRow };

export interface LinkManagerShape {
  /** The link to a paired host (made on first use); `NotFound` when this Mac holds no pairing with it. */
  readonly link: (hostId: string) => Effect.Effect<HostLink, NotFound>;
  /** The link if one exists now (never makes one, never reads the key). */
  readonly existing: (hostId: string) => HostLink | undefined;
  readonly watch: (hostId: string) => Stream.Stream<RemoteLink, NotFound>;
  /**
   * Ends a host's link (its pairing is being forgotten): the host is sent a signed `/unpair` first
   * (bounded by `UNPAIR_TIMEOUT_MS`), then its windows see `removed`. The caller deletes the row after.
   */
  readonly forget: (hostId: string) => Effect.Effect<void>;
}
export class LinkManager extends Context.Service<LinkManager, LinkManagerShape>()("aftermath/LinkManager") {}

export interface LinkManagerConfig {
  readonly sealer: Sealer | undefined;
  readonly dialer: RemoteDialerShape;
  /** This server's own version, compared with the host's `GetAppInfo`. */
  readonly appVersion: string;
  /** The routes discovery sees for a host now (empty when it is not advertising). */
  readonly discover: (hostId: string) => Promise<readonly RemoteRoute[]>;
  readonly now?: () => number;
  /**
   * This Mac's sign-outs (Task 10): pairing follows the account. On each, a signed `POST /unpair` goes
   * to every host this Mac pairs with (each bounded by `UNPAIR_TIMEOUT_MS`), then every pin and device
   * key is deleted and the links end (`removed`). A host it could not reach refuses the deleted key
   * anyway: the key no longer exists.
   */
  readonly signOuts?: Stream.Stream<void> | undefined;
  /**
   * Remote final wave I1: this Mac's sign-ins. A sign-out's unpairing that failed is retried on
   * each (and at boot); until it has run, no host paired before that sign-out is linked.
   */
  readonly signIns?: Stream.Stream<void> | undefined;
  /** E2E (`AFTERMATH_TEST_FAIL_UNPAIR_ALL_FILE`): while this file exists, the sign-out's unpairing fails. */
  readonly testFailUnpairAllFile?: string | undefined;
  /**
   * Fix round 1 (I1): while a host's link is held (its window open), the control socket watches the
   * host's workspace (`WatchWorkspace`: a person's is filtered to its grants on the host) and reports
   * each thread that starts waiting for an approval or ends a turn. The first view of each connection
   * is the baseline (a reconnect never repeats old news).
   */
  readonly onHostActivity?: ((activity: HostActivity) => void) | undefined;
  /**
   * Cloud 3: false for a host that must not be dialed now (a cloud host its control plane reports
   * asleep). Every dial asks first, so no background connection reaches (or wakes) a sleeping host;
   * the link stays `reconnecting` until it is woken.
   */
  readonly mayDial?: ((hostId: string) => Promise<boolean>) | undefined;
  /** That host is starting: `mayDial` is asked again every `LINK_WAKING_MS`. */
  readonly waking?: ((hostId: string) => boolean) | undefined;
  /**
   * AFT-546: whether the host's relay room is tried, after every other route (this Mac is signed
   * in, so its dialer can get relay tickets). Read at each dial: signing in or out takes effect on
   * the next one.
   */
  readonly relayFallback?: (() => boolean) | undefined;
}

const HTTP_OK = 200;
/** A `/noise-key` answer is a small JSON object. */
const NOISE_ANSWER_MAX = 1024;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const askCapabilities = (ws: WebSocket): void => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ _tag: "Request", id: HOST_CAPABILITIES_REQUEST_ID, tag: "GetHostCapabilities", payload: {}, headers: BACKGROUND_CALL }));
};
/** `ms` spread by up to `RECONNECT_JITTER` either way. */
const jittered = (ms: number): number => Math.round(ms * (1 + (Math.random() * 2 - 1) * RECONNECT_JITTER));

const makeLink = (
  row: PairingRow,
  config: LinkManagerConfig,
  persistRoute: (hostId: string, routes: readonly RemoteRoute[], trusted: (r: RemoteRoute) => boolean, learned: readonly RemoteRoute[]) => void,
  onStop: () => void,
  persistHostNoise: (hostId: string, pub: string) => void = () => undefined,
): ManagedLink => {
  const now = config.now ?? Date.now;
  const sealer = config.sealer;
  if (sealer === undefined) throw new Error("no data key");
  const der = Buffer.from(sealer.open(row.sealed));
  const deviceKey: KeyObject = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  der.fill(0);
  const pin = pinKeyOf(row.hostPub);
  /** Noise spec: this pairing's static (derived from the device key) and the host's, once registered. */
  const noiseStatic = noiseStaticOf(deviceKey);
  let hostNoise: Buffer | undefined = row.hostNoisePub === null ? undefined : noisePubBytes(row.hostNoisePub);
  const prologue = noisePrologue(row.hostId);
  let routes: RemoteRoute[] = row.routes.slice(0, LINK_LAST_ADDRESSES_MAX);
  /**
   * Addresses this host proved before: a failing proof there is final; anywhere else it is skipped.
   * An address leaves it when it answers for another host or falls off the last good list (M3).
   */
  const trusted = new Set<string>(routes.map(routeKey).filter((k) => !row.untrusted.has(k)));
  let learned: RemoteRoute[] = [...row.learned];
  const save = () => persistRoute(row.hostId, routes, (r) => trusted.has(routeKey(r)), learned);
  let discovered: RemoteRoute[] = [];
  const failover = makeFailover(now);
  /** The workspace as last seen on the online control socket (Machines' honest state). */
  let observed: ObservedActivity | undefined;
  let hostHealth: HostHealth | undefined;
  let hostCapabilities: MachineCapabilities | undefined;
  /** The Bonjour lookup in flight, if any (one at a time; its answer lands in `discovered`). */
  let discovering: Promise<void> | undefined;
  const discover = (): Promise<void> => {
    discovering ??= config
      .discover(row.hostId)
      .then(
        (found) => {
          discovered = [...found];
        },
        () => undefined,
      )
      .finally(() => {
        discovering = undefined;
      });
    return discovering;
  };

  let state: RemoteLinkState = "connecting";
  let hint: RemoteLinkHint | undefined;
  /** The kind of route the online control socket runs over; undefined while not online. */
  let via: RouteKind | undefined;
  const listeners = new Set<(l: RemoteLink) => void>();
  const enders = new Set<() => void>();
  const downs = new Set<() => void>();
  const view = (): RemoteLink => ({
    hostId: row.hostId,
    hostName: row.name,
    state,
    ...(hint === undefined ? {} : { hint }),
    ...(via === undefined || state !== "online" ? {} : { via }),
  });
  const publish = () => {
    const v = view();
    for (const l of listeners) l(v);
  };
  const setState = (next: RemoteLinkState) => {
    if (next === state) return;
    state = next;
    // The reset hint belongs to a link that keeps failing; any other state clears it.
    if (next !== "connecting" && next !== "reconnecting") hint = undefined;
    publish();
  };
  const setHint = (next: RemoteLinkHint | undefined) => {
    if (next === hint) return;
    hint = next;
    publish();
  };

  let stopped = false;
  let control: WebSocket | undefined;
  let users = 0;
  let linger: ReturnType<typeof setTimeout> | undefined;
  let running = false;

  /**
   * A control dial asks Bonjour afresh and tries its address first (waiting at most
   * `LINK_BONJOUR_WAIT_MS` while last good addresses exist); other dials follow the last good addresses.
   * The learned tailnet routes come last either way (Tailscale spec).
   */
  const candidates = async (control: boolean): Promise<RemoteRoute[]> => {
    if (routes.length === 0 && learned.length === 0) await discover();
    else if (routes.length === 0) {
      // Only learned routes: away from the LAN, Bonjour gets its short wait, not the full discovery.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([discover(), new Promise<void>((r) => (timer = setTimeout(r, LINK_BONJOUR_WAIT_MS)))]);
      clearTimeout(timer);
    }
    else if (control) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([discover(), new Promise<void>((r) => (timer = setTimeout(r, LINK_BONJOUR_WAIT_MS)))]);
      clearTimeout(timer);
    }
    // Cloud 2: by kind (direct, LAN, Tailscale), a route that just failed behind the rest (failover).
    const relay = config.relayFallback?.() === true ? [relayRouteOf(row.hostId)] : [];
    return failover.order(control ? mergeRoutes(discovered, routes, learned, relay) : mergeRoutes(routes, discovered, learned, relay));
  };
  /**
   * An address that now answers for another host was reassigned: no longer trusted (a failing proof
   * there is never final again until this host proves itself there). It is still dialed: the host may
   * come back to it (a transient foreign answer must not strand a link with one address).
   */
  const forgetRoute = (route: RemoteRoute) => {
    if (!trusted.delete(routeKey(route))) return;
    // Durable: a re-created link (or a restart) must not trust it again (fix round 2, N1).
    if (routes.some((r) => sameRoute(r, route))) save();
  };

  const connect = async (control: boolean, secure: boolean) => {
    const rs = hostNoise;
    // Nothing goes over the relay in plaintext: without Noise (registering the static) it is not tried.
    const tried = (await candidates(control)).filter((r) => r.kind !== "relay" || (secure && rs !== undefined));
    const { socket, route, proven } = await provenConnection({
      dialer: config.dialer,
      routes: tried,
      hostId: row.hostId,
      pin,
      now,
      trusted: (r) => trusted.has(routeKey(r)),
      onForeign: forgetRoute,
      secure: secure && rs !== undefined ? (s) => initiate(s, { prologue, s: noiseStatic, rs, timeoutMs: REMOTE_DIAL_TIMEOUT_MS }) : undefined,
    }).then(
      (won) => {
        failover.record(tried, won.route);
        return won;
      },
      (e: unknown) => {
        failover.record(tried, undefined);
        throw e;
      },
    );
    // The relay is not an address of the host: it is never stored with the last good ones.
    if (route.kind === "relay") return { socket, route: proven };
    const regained = !trusted.has(routeKey(route));
    trusted.add(routeKey(route));
    trusted.add(routeKey(proven));
    if (routes[0] === undefined || !sameRoute(routes[0], route)) {
      // Newest first, at most `LINK_LAST_ADDRESSES_MAX`: an address that falls off is no longer trusted.
      const next = [route, ...routes.filter((r) => !sameRoute(r, route))];
      routes = next.slice(0, LINK_LAST_ADDRESSES_MAX);
      for (const dropped of next.slice(LINK_LAST_ADDRESSES_MAX)) if (!sameRoute(dropped, proven)) trusted.delete(routeKey(dropped));
      save();
    } else if (regained) save();
    return { socket, route: proven };
  };
  /**
   * Noise spec, "Client": registers this pairing's static with the host over a proven plaintext
   * connection (a signed `POST /noise-key`, public keys only) and keeps the host's, checked against the
   * pin. The proof on that connection is what tells a reset host (`identity-changed`) apart.
   */
  const register = async (): Promise<void> => {
    const { socket, route } = await connect(true, false);
    const body = JSON.stringify(signBinding(deviceKey, row.deviceId, noiseStatic.publicKey));
    const answer = await new Promise<{ status: number; refusal: unknown; text: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          createConnection: (() => socket) as never,
          host: route.address,
          port: route.port,
          method: "POST",
          path: NOISE_KEY_PATH,
          headers: { ...signedHeaders("POST", NOISE_KEY_PATH), connection: "close", "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
          timeout: REMOTE_DIAL_TIMEOUT_MS,
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (c: string) => {
            text += c;
            if (text.length > NOISE_ANSWER_MAX) req.destroy();
          });
          res.once("end", () => resolve({ status: res.statusCode ?? 0, refusal: res.headers[HEADER_REFUSAL.toLowerCase()], text }));
          res.once("error", reject);
        },
      );
      req.once("timeout", () => req.destroy(new DialError({ reason: "timeout" })));
      req.once("error", reject);
      req.end(body);
    }).finally(() => socket.destroy());
    // The host's explicit answer that this device was ended (a revoked or unpaired device signing
    // with its own key): final, like the upgrade's; a bare refusal stays transient.
    if (answer.status === HTTP_UNAUTHORIZED && answer.refusal === REFUSAL_UNPAIRED) throw new Unpaired();
    if (answer.status !== HTTP_OK) throw new DialError({ reason: "refused" });
    let parsed: { pub?: unknown; sig?: unknown } = {};
    try {
      parsed = JSON.parse(answer.text) as typeof parsed;
    } catch {
      // not a binding
    }
    const raw = verifyHostBinding(pin, row.hostId, parsed);
    if (raw === undefined) throw new DialError({ reason: "refused" });
    hostNoise = raw;
    persistHostNoise(row.hostId, raw.toString("base64url"));
  };
  /**
   * Every connection to the host is Noise (spec): registered first when this pairing has no host
   * static yet; a handshake every route refused re-registers once, then fails like an unreachable host.
   */
  const dial = async (control: boolean) => {
    if (config.mayDial !== undefined && !(await config.mayDial(row.hostId))) throw new DialError({ reason: "refused" });
    if (hostNoise === undefined) await register();
    try {
      return await connect(control, true);
    } catch (e) {
      if (!(e instanceof NoiseRefused)) throw e;
      await register();
      return await connect(control, true);
    }
  };
  const verifiedSocket: HostLink["verifiedSocket"] = () => dial(false);
  /** The host's tailnet routes (`GetHostRoutes`): a new answer replaces the learned set, stored at once. */
  const learn = (next: readonly RemoteRoute[]) => {
    if (routesText([], () => true, next) === routesText([], () => true, learned)) return;
    learned = [...next];
    save();
  };

  const signedHeaders: HostLink["signedHeaders"] = (method, pathAndQuery) => {
    const ts = String(now());
    const nonce = randomBytes(NONCE_BYTES).toString(B64URL);
    const sig = sign(null, canonicalRequest({ hostId: row.hostId, method, pathAndQuery, ts, nonce }), deviceKey).toString(B64URL);
    return { [HEADER_DEVICE]: row.deviceId, [HEADER_TS]: ts, [HEADER_NONCE]: nonce, [HEADER_SIG]: sig };
  };

  class VerifiedAgent extends Agent {
    override createConnection(_options: ClientRequestArgs, callback?: (err: Error | null, stream: Duplex) => void): undefined {
      verifiedSocket().then(
        ({ socket }) => callback?.(null, socket),
        (e: unknown) => callback?.(e instanceof Error ? e : new Error(String(e)), undefined as never),
      );
      return undefined;
    }
  }
  const agent = new VerifiedAgent({ keepAlive: true, maxSockets: REMOTE_HTTP_SOCKETS_MAX });

  let askedId = FIRST_ASKED_ID;
  const asked = new Map<string, { readonly answer: (exit: unknown) => void; readonly fail: (e: Error) => void; readonly chunk?: LinkStreamEvents["chunk"] }>();
  const request: HostLink["request"] = (tag, payload, background = false) =>
    new Promise((answer, fail) => {
      if (state !== "online" || control?.readyState !== WebSocket.OPEN) return fail(new Error("offline"));
      const id = String(askedId++);
      asked.set(id, { answer, fail });
      control.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: background ? BACKGROUND_CALL : [] }));
    });
  const stream: HostLink["stream"] = (tag, payload, on) => {
    const ws = control;
    if (state !== "online" || ws?.readyState !== WebSocket.OPEN) {
      queueMicrotask(() => on.fail(new Error("offline")));
      return () => undefined;
    }
    const id = String(askedId++);
    asked.set(id, { answer: on.exit, fail: on.fail, chunk: on.chunk });
    ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: BACKGROUND_CALL }));
    return () => {
      if (asked.delete(id) && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ _tag: "Interrupt", requestId: id }));
    };
  };
  const failAsked = () => {
    for (const a of asked.values()) a.fail(new Error("offline"));
    asked.clear();
  };

  type Outcome = { readonly kind: "final"; readonly state: RemoteLinkState } | { readonly kind: "down"; readonly wasOnline: boolean; readonly skew?: true };

  /** One control socket: a proven connection, a signed upgrade, `GetAppInfo`, then held until it closes. */
  const controlOnce = async (): Promise<Outcome> => {
    let verified: { socket: Duplex; route: RemoteRoute };
    try {
      verified = await dial(true);
    } catch (e) {
      if (e instanceof IdentityChanged) return { kind: "final", state: "identity-changed" };
      if (e instanceof Unpaired) return { kind: "final", state: "removed" };
      if (e instanceof ClockSkew) return { kind: "down", wasOnline: false, skew: true };
      return { kind: "down", wasOnline: false };
    }
    if (stopped) {
      verified.socket.destroy();
      return { kind: "down", wasOnline: false };
    }
    return new Promise<Outcome>((resolve) => {
      const { socket, route } = verified;
      const ws = new WebSocket(`ws://${bracket(route.address)}:${route.port}${RPC_PATH}`, {
        createConnection: (() => socket) as never,
        headers: signedHeaders("GET", RPC_PATH),
        perMessageDeflate: false,
        handshakeTimeout: REMOTE_DIAL_TIMEOUT_MS,
        maxPayload: REMOTE_WS_MAX_PAYLOAD_BYTES,
      });
      control = ws;
      let online = false;
      /** Thread statuses as of the last workspace view on this connection (undefined: no baseline yet). */
      let statuses: Map<string, string> | undefined;
      const seeWorkspace = (value: unknown) => {
        observed = activityOfWorkspace(value);
        publish();
        const next = new Map<string, string>();
        for (const p of (value as WorkspaceView).projects ?? []) {
          for (const t of p.threads ?? []) {
            if (typeof t.id !== "string" || typeof t.status !== "string") continue;
            next.set(t.id, t.status);
            if (statuses === undefined) continue;
            const before = statuses.get(t.id);
            const kind =
              t.status === "awaiting-approval" && before !== "awaiting-approval"
                ? ("approval" as const)
                : before === "running" && t.status === "idle"
                  ? ("turn-finished" as const)
                  : undefined;
            if (kind !== undefined)
              config.onHostActivity?.({
                hostId: row.hostId,
                hostName: row.name,
                kind,
                threadId: t.id,
                title: typeof t.title === "string" ? t.title : "",
                projectName: typeof p.project?.name === "string" ? p.project.name : "",
              });
          }
        }
        statuses = next;
      };
      let settled = false;
      // Liveness: a ping every `LINK_PING_MS`; nothing back for `LINK_DEAD_AFTER_MS` ends the socket.
      let pinger: ReturnType<typeof setInterval> | undefined;
      let healthPoll: ReturnType<typeof setInterval> | undefined;
      let capabilitiesPoll: ReturnType<typeof setInterval> | undefined;
      const askHealth = () => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ _tag: "Request", id: HOST_HEALTH_REQUEST_ID, tag: "GetHostHealth", payload: {}, headers: BACKGROUND_CALL }));
      };
      let dead: ReturnType<typeof setTimeout> | undefined;
      const alive = () => {
        // A late pong after the socket finished re-arms nothing.
        if (settled) return;
        if (dead !== undefined) clearTimeout(dead);
        dead = setTimeout(() => ws.terminate(), LINK_DEAD_AFTER_MS);
      };
      const finish = (o: Outcome) => {
        if (settled) return;
        settled = true;
        if (pinger !== undefined) clearInterval(pinger);
        if (healthPoll !== undefined) clearInterval(healthPoll);
        if (capabilitiesPoll !== undefined) clearInterval(capabilitiesPoll);
        if (dead !== undefined) clearTimeout(dead);
        if (control === ws) control = undefined;
        failAsked();
        observed = undefined;
        hostHealth = undefined;
        if (online) for (const l of [...downs]) l();
        resolve(o);
      };
      ws.once("unexpected-response", (_req, res) => {
        const refusal = res.headers[HEADER_REFUSAL.toLowerCase()];
        res.resume();
        socket.destroy();
        // Only the host's explicit answer means the pairing is gone; a bare 401 is transient.
        if (res.statusCode === HTTP_UNAUTHORIZED && refusal === REFUSAL_UNPAIRED) finish({ kind: "final", state: "removed" });
        else finish({ kind: "down", wasOnline: false });
      });
      ws.once("error", () => finish({ kind: "down", wasOnline: online }));
      ws.on("pong", alive);
      ws.once("open", () => {
        alive();
        // A large answer on a slow link comes as one message: its bytes are a sign of life too.
        socket.on("data", alive);
        pinger = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.ping();
        }, LINK_PING_MS);
        ws.send(JSON.stringify({ _tag: "Request", id: APP_INFO_REQUEST_ID, tag: "GetAppInfo", payload: {}, headers: BACKGROUND_CALL }));
      });
      ws.on("message", (data) => {
        alive();
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(data));
        } catch {
          return;
        }
        for (const raw of Array.isArray(parsed) ? parsed : [parsed]) {
          const m = raw as { _tag?: string; requestId?: string; values?: unknown[]; exit?: { _tag?: string; value?: { version?: unknown } & unknown } };
          if (m._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
          if (m._tag === "Chunk" && m.requestId === WORKSPACE_REQUEST_ID) {
            ws.send(JSON.stringify({ _tag: "Ack", requestId: WORKSPACE_REQUEST_ID }));
            for (const v of m.values ?? []) seeWorkspace(v);
            continue;
          }
          const reads = m._tag === "Chunk" && m.requestId !== undefined ? asked.get(m.requestId)?.chunk : undefined;
          if (reads !== undefined) {
            const { requestId } = m;
            void reads(m.values ?? []).then(() => {
              if (asked.has(requestId!) && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ _tag: "Ack", requestId }));
            });
            continue;
          }
          const waits = m._tag === "Exit" && m.requestId !== undefined ? asked.get(m.requestId) : undefined;
          if (waits !== undefined) {
            asked.delete(m.requestId!);
            waits.answer(m.exit);
            continue;
          }
          if (m._tag === "Exit" && m.requestId === HOST_HEALTH_REQUEST_ID) {
            hostHealth = m.exit?._tag === "Success" ? healthOf(m.exit.value) : undefined;
            continue;
          }
          if (m._tag === "Exit" && m.requestId === HOST_CAPABILITIES_REQUEST_ID) {
            // An error (an older host) keeps what it said before, if anything.
            if (m.exit?._tag === "Success") hostCapabilities = capabilitiesOf(m.exit.value) ?? hostCapabilities;
            continue;
          }
          if (m._tag === "Exit" && m.requestId === HOST_ROUTES_REQUEST_ID) {
            if (m.exit?._tag === "Success") learn(learnedOf(m.exit.value));
            continue;
          }
          if (m._tag !== "Exit" || m.requestId !== APP_INFO_REQUEST_ID || online) continue;
          if (m.exit?._tag === "Success" && m.exit.value?.version === config.appVersion) {
            online = true;
            // AFT-551: a relay route that punched through the NATs runs on the direct path: "Direct".
            via = route.kind === "relay" && isDirectPath(socket) ? "direct" : route.kind;
            setState("online");
            ws.send(JSON.stringify({ _tag: "Request", id: HOST_ROUTES_REQUEST_ID, tag: "GetHostRoutes", payload: {}, headers: BACKGROUND_CALL }));
            // Cloud 2: the Machines list's health notices for this host.
            askHealth();
            healthPoll = setInterval(askHealth, LINK_HEALTH_MS);
            // AFT-627: what it can run, for runner placement.
            askCapabilities(ws);
            capabilitiesPoll = setInterval(() => askCapabilities(ws), CAPABILITIES_REFRESH_MS);
            if (config.onHostActivity !== undefined)
              ws.send(JSON.stringify({ _tag: "Request", id: WORKSPACE_REQUEST_ID, tag: "WatchWorkspace", payload: {}, headers: BACKGROUND_CALL }));
          } else {
            ws.close(NORMAL_CLOSE);
            finish({ kind: "final", state: "version-mismatch" });
          }
        }
      });
      ws.once("close", (code) => {
        if (code === REMOTE_CLOSE.revoked || code === REMOTE_CLOSE.unpaired) return finish({ kind: "final", state: "removed" });
        if (code === REMOTE_CLOSE.hostSignedOut) return finish({ kind: "final", state: "host-signed-out" });
        if (code === REMOTE_CLOSE.identityReset) return finish({ kind: "final", state: "identity-changed" });
        finish({ kind: "down", wasOnline: online });
      });
    });
  };

  /** Ends the wait between two dials; undefined while none is waiting. */
  let wake: (() => void) | undefined;
  const wait = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => wake?.(), ms);
      wake = () => {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      };
    });

  /** Dials in a row that never came online (the reset hint after `LINK_RESET_HINT_AFTER_DIALS`). */
  let failed = 0;
  const loop = async () => {
    running = true;
    let attempt = 0;
    failed = 0;
    while (!stopped) {
      const outcome = await controlOnce();
      if (stopped) break;
      if (outcome.kind === "final") {
        setState(outcome.state);
        break;
      }
      if (outcome.wasOnline) {
        attempt = 0;
        failed = 0;
        setHint(undefined);
      }
      // Starting: nothing was dialed, so nothing failed, and the first dials once it is up come quickly.
      if (!outcome.wasOnline && config.waking?.(row.hostId) === true) {
        attempt = 0;
        await wait(LINK_WAKING_MS);
        continue;
      }
      // A clock difference is not a host that went away: it never counts toward the reset hint.
      if (outcome.skew !== true) failed += 1;
      if (outcome.skew === true) setState("clock-skew");
      else if (state !== "connecting" || outcome.wasOnline) setState("reconnecting");
      if (outcome.skew !== true && failed >= LINK_RESET_HINT_AFTER_DIALS) setHint("maybe-reset");
      await wait(jittered(RECONNECT_BACKOFF_MS[Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1)]!));
      attempt += 1;
    }
    running = false;
  };

  const stop = (finalState?: RemoteLinkState) => {
    if (stopped) return;
    if (finalState !== undefined) setState(finalState);
    stopped = true;
    if (linger !== undefined) clearTimeout(linger);
    control?.close(NORMAL_CLOSE);
    agent.destroy();
    onStop();
    // Every watcher's stream ends, final state or not: a window subscribes again (Task 7 M5).
    for (const end of [...enders]) end();
    enders.clear();
    listeners.clear();
  };

  const scheduleLinger = () => {
    if (linger !== undefined) clearTimeout(linger);
    linger = setTimeout(() => stop(), REMOTE_LINK_LINGER_MS);
  };

  const acquire = () => {
    users += 1;
    if (linger !== undefined) {
      clearTimeout(linger);
      linger = undefined;
    }
    if (!running && !stopped && !REMOTE_LINK_FINAL_STATES.has(state)) void loop();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      users -= 1;
      if (users === 0) scheduleLinger();
    };
  };

  // A link nobody holds (made by a lookup) never outlives the linger with its key opened.
  scheduleLinger();

  const settledState: HostLink["settled"] = (ms) =>
    new Promise((resolve) => {
      const done = (s: RemoteLinkState) => s === "online" || REMOTE_LINK_FINAL_STATES.has(s);
      if (done(state) || stopped) return resolve(state);
      const timer = setTimeout(() => {
        listeners.delete(listener);
        resolve(state);
      }, ms);
      const listener = (l: RemoteLink) => {
        if (!done(l.state)) return;
        clearTimeout(timer);
        listeners.delete(listener);
        resolve(l.state);
      };
      listeners.add(listener);
    });

  return {
    hostId: row.hostId,
    hostName: row.name,
    row,
    current: () => state,
    held: () => users > 0 && !stopped,
    settled: settledState,
    verifiedSocket,
    request,
    stream,
    signedHeaders,
    agent,
    acquire,
    subscribe: (listener, onEnd) => {
      if (stopped) {
        onEnd?.();
        return () => undefined;
      }
      listeners.add(listener);
      if (onEnd !== undefined) enders.add(onEnd);
      return () => {
        listeners.delete(listener);
        if (onEnd !== undefined) enders.delete(onEnd);
      };
    },
    onDown: (listener) => {
      downs.add(listener);
      return () => downs.delete(listener);
    },
    via: () => (state === "online" ? via : undefined),
    view,
    activity: () => (state === "online" ? observed : undefined),
    health: () => (state === "online" ? hostHealth : undefined),
    capabilities: () => hostCapabilities,
    dialFailed: () => state !== "online" && failed > 0,
    refreshCapabilities: () => {
      if (state === "online" && control !== undefined) askCapabilities(control);
    },
    failingRoutes: () => failover.failing(),
    dialNow: () => wake?.(),
    stop,
  };
};

export const linkManagerLayer = (config: LinkManagerConfig) =>
  Layer.effect(
    LinkManager,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const links = new Map<string, ManagedLink>();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const l of [...links.values()]) l.stop();
        }),
      );

      const readRow = (hostId: string) =>
        sql<{ hostId: string; name: string; hostPub: string; deviceId: string; sealed: string; lastAddresses: string; hostNoisePub: string | null }>`
          SELECT host_id AS hostId, name, host_pub AS hostPub, device_id AS deviceId, device_key_sealed AS sealed, last_addresses AS lastAddresses,
            host_noise_pub AS hostNoisePub
          FROM paired_hosts WHERE host_id = ${hostId}`.pipe(Effect.orDie);

      /** Noise spec: the host's static, kept for this pairing only (the row's device key must still be this link's). */
      const persistHostNoise = (hostId: string, pub: string, deviceId: string) => {
        Effect.runFork(sql`UPDATE paired_hosts SET host_noise_pub = ${pub} WHERE host_id = ${hostId} AND device_id = ${deviceId}`.pipe(Effect.ignore));
      };

      const persistRoute = (hostId: string, routes: readonly RemoteRoute[], trusted: (r: RemoteRoute) => boolean, learned: readonly RemoteRoute[]) => {
        const text = routesText(routes, trusted, learned);
        Effect.runFork(sql`UPDATE paired_hosts SET last_addresses = ${text} WHERE host_id = ${hostId}`.pipe(Effect.ignore));
      };

      /** Remote final wave I1: the sign-out whose unpairing has not finished (its ISO time), else null. */
      let unpairPending: string | null = Option.getOrNull(yield* settingsDb.get(UNPAIR_PENDING_KEY)) || null;
      /** True when `hostId` was paired at or before the pending sign-out: it is not this account's any more. */
      const pendingUnpair = (hostId: string) =>
        Effect.suspend(() => {
          const at = unpairPending;
          if (at === null) return Effect.succeed(false);
          return sql<{ n: number }>`SELECT COUNT(*) AS n FROM paired_hosts WHERE host_id = ${hostId} AND paired_at <= ${at}`.pipe(
            Effect.map((rows) => (rows[0]?.n ?? 0) > 0),
            Effect.orElseSucceed(() => true),
          );
        });

      const link: LinkManagerShape["link"] = (hostId) =>
        Effect.gen(function* () {
          // Remote final wave I1: a host paired before a sign-out whose unpairing failed is never linked.
          if (yield* pendingUnpair(hostId)) {
            links.get(hostId)?.stop("removed");
            return yield* Effect.fail(new NotFound({ what: "paired-host", id: hostId }));
          }
          return yield* openLink(hostId);
        });

      const openLink: LinkManagerShape["link"] = (hostId) =>
        Effect.gen(function* () {
          const notFound = new NotFound({ what: "paired-host", id: hostId });
          if (!REMOTE_HOST_ID_PATTERN.test(hostId) || config.sealer === undefined) return yield* Effect.fail(notFound);
          const [row] = yield* readRow(hostId);
          const cached = links.get(hostId);
          if (row === undefined) {
            cached?.stop("removed");
            return yield* Effect.fail(notFound);
          }
          // Re-paired (another device key or pin) since the link was made: the old link goes (M5).
          if (cached !== undefined) {
            if (cached.row.deviceId === row.deviceId && cached.row.hostPub === row.hostPub && cached.row.sealed === row.sealed) return cached;
            cached.stop();
          }
          const made: ManagedLink = yield* Effect.try({
            try: () =>
              makeLink(
                {
                  hostId: row.hostId,
                  name: row.name,
                  hostPub: row.hostPub,
                  deviceId: row.deviceId,
                  sealed: row.sealed,
                  hostNoisePub: row.hostNoisePub,
                  ...(({ routes, learned, untrusted }) => ({ routes, learned, untrusted }))(routesOf(row.lastAddresses)),
                },
                config,
                persistRoute,
                () => {
                  if (links.get(hostId) === made) links.delete(hostId);
                },
                (id, pub) => persistHostNoise(id, pub, row.deviceId),
              ),
            // A device key the data key cannot open: as good as no pairing.
            catch: () => notFound,
          });
          links.set(hostId, made);
          return made;
        });

      const watch: LinkManagerShape["watch"] = (hostId) =>
        Stream.unwrap(
          Effect.map(link(hostId), (l) =>
            Stream.callback<RemoteLink>((queue) =>
              Effect.acquireRelease(
                Effect.sync(() => {
                  const release = l.acquire();
                  Queue.offerUnsafe(queue, l.view());
                  const unsubscribe = l.subscribe(
                    (v) => Queue.offerUnsafe(queue, v),
                    () => Queue.endUnsafe(queue),
                  );
                  return () => {
                    unsubscribe();
                    release();
                  };
                }),
                (done) => Effect.sync(done),
              ),
            ),
          ),
        );

      /** One signed `POST /unpair` through a proven connection; settles (never fails) within `UNPAIR_TIMEOUT_MS`. */
      const postUnpair = (l: HostLink): Promise<void> =>
        new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(finish, UNPAIR_TIMEOUT_MS);
          l.verifiedSocket().then(({ socket, route }) => {
            if (done) {
              socket.destroy();
              return;
            }
            const req = httpRequest(
              {
                createConnection: (() => socket) as never,
                host: route.address,
                port: route.port,
                method: "POST",
                path: UNPAIR_PATH,
                headers: { ...l.signedHeaders("POST", UNPAIR_PATH), connection: "close", "content-length": "0" },
              },
              (res) => {
                res.resume();
                res.once("end", finish);
                res.once("close", finish);
              },
            );
            req.once("error", finish);
            req.end();
          }, finish);
        });

      /** Tells the host this Mac's device is gone (when it answers in time), then ends the link (`removed`). */
      const unpairHost = (hostId: string) =>
        Effect.gen(function* () {
          const opened = yield* Effect.exit(openLink(hostId));
          if (Exit.isSuccess(opened)) yield* Effect.promise(() => postUnpair(opened.value));
          links.get(hostId)?.stop("removed");
        });

      /**
       * Remote final wave I1: unpairs every host paired at or before the pending sign-out (a signed
       * `/unpair`, then its pin and device key go), then clears the mark. A failure is logged and
       * kept for the next boot or sign-in, and every such host's link ends now. True when done.
       */
      const finishUnpair: Effect.Effect<boolean> = Effect.suspend(() => {
        const at = unpairPending;
        if (at === null) return Effect.succeed(true);
        return Effect.gen(function* () {
          if (config.testFailUnpairAllFile !== undefined && existsSync(config.testFailUnpairAllFile)) {
            return yield* Effect.die(new Error("the sign-out's unpairing failed (test switch)"));
          }
          const rows = yield* sql<{ hostId: string }>`SELECT host_id AS hostId FROM paired_hosts WHERE paired_at <= ${at}`.pipe(Effect.orDie);
          yield* Effect.forEach(
            rows,
            ({ hostId }) => unpairHost(hostId).pipe(Effect.andThen(sql`DELETE FROM paired_hosts WHERE host_id = ${hostId}`.pipe(Effect.orDie))),
            { concurrency: "unbounded", discard: true },
          );
          if (unpairPending === at) unpairPending = null;
          yield* settingsDb.set(UNPAIR_PENDING_KEY, "").pipe(
            Effect.catchCause(() => Effect.sync(() => console.error("[remote] could not clear the pending unpairing mark"))),
          );
          return true;
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              console.error("[remote] sign-out could not end every pairing; tried again at the next boot or sign-in");
              // Nothing paired before the sign-out stays linked meanwhile.
              for (const l of [...links.values()]) l.stop("removed");
              return false;
            }).pipe(Effect.tap(() => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause as Cause.Cause<never>) : Effect.void))),
          ),
        );
      });

      const unpairAll = Effect.gen(function* () {
        // Recorded first (memory, then the database), so a failed unpairing is retried and refused meanwhile.
        const at = new Date().toISOString();
        unpairPending = at;
        yield* settingsDb.set(UNPAIR_PENDING_KEY, at).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.catchCause(() => Effect.sync(() => console.error("[remote] could not record the pending unpairing"))),
        );
        yield* finishUnpair;
      });
      if (config.signOuts !== undefined) yield* Stream.runForEach(config.signOuts, () => unpairAll).pipe(Effect.forkScoped);
      // Remote final wave I1: a pending unpairing is retried at boot and at each sign-in.
      yield* Effect.forkScoped(finishUnpair);
      if (config.signIns !== undefined) yield* Stream.runForEach(config.signIns, () => finishUnpair).pipe(Effect.forkScoped);

      return {
        link,
        existing: (hostId) => links.get(hostId),
        watch,
        // Forget (Task 10): the host is told too (`/unpair`), so it ends the device and its sockets
        // instead of keeping a pairing nobody holds the key of.
        forget: unpairHost,
      } satisfies LinkManagerShape;
    }),
  );

/** Discovery's routes for one host, from the first list that names it within `REMOTE_DISCOVERY_MS`. */
export const discoverRoutes =
  (discovered: Stream.Stream<readonly { hostId: string; addresses: readonly string[]; port: number }[]>) =>
  (hostId: string): Promise<readonly RemoteRoute[]> =>
    Effect.runPromise(
      discovered.pipe(
        Stream.map((hosts) => hosts.find((h) => h.hostId === hostId)),
        Stream.filter((h) => h !== undefined),
        Stream.take(1),
        Stream.runHead,
        Effect.timeoutOption(REMOTE_DISCOVERY_MS),
        Effect.map((found) => {
          const h = found._tag === "Some" && found.value._tag === "Some" ? found.value.value : undefined;
          return h === undefined ? [] : h!.addresses.map((address): RemoteRoute => ({ kind: "lan", address, port: h!.port }));
        }),
        Effect.catchCause(() => Effect.succeed([] as RemoteRoute[])),
      ),
    );

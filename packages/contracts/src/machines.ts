import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { AgentAuthSummary } from "./agent-credentials.js";
import { DbError, NotFound } from "./errors.js";
import { COLUMN_PLACEMENT_ID_MAX, ColumnPlacement, MachineCapabilities, MERGE_CHECK_KEY_MAX, PlacementColumn, ProjectPlacement, RunnerCheckResult } from "./runner-machines.js";

/*
 * Machines (Cloud 2, spec 2026-12-11 "UX decisions" 1 and 3): one list of every machine Aftermath can
 * use — this Mac, other Macs, cloud hosts, own servers — each with an honest state, the route in use,
 * health notices and, when it cannot be reached, a staged diagnosis. Browser-safe: Schema and
 * constants only.
 */

// ---------------------------------------------------------------- kinds, states, routes

/** `cloud`: a managed host (Cloud 3 provisions them); `server`: the owner's own Linux server. */
export const MACHINE_KINDS = ["this-mac", "mac", "cloud", "server"] as const;
export const MachineKind = Schema.Literals(MACHINE_KINDS);
export type MachineKind = typeof MachineKind.Type;

/**
 * What the machine is doing, as last **observed** (never "done" when nobody saw it finish):
 * - `working`: a turn or a card run is running there;
 * - `waiting`: something there waits for the owner (an approval, a question);
 * - `done`: reachable, and the last turn seen there ended (nothing running, nothing waiting);
 * - `asleep`: a cloud host stopped to save cost (opening it wakes it);
 * - `offline`: it was reached before and cannot be reached now;
 * - `unknown`: never reached from here (or not since this app started and no link is up).
 */
export const MACHINE_STATES = ["working", "waiting", "done", "asleep", "offline", "unknown"] as const;
export const MachineState = Schema.Literals(MACHINE_STATES);
export type MachineState = typeof MachineState.Type;

/**
 * How a machine is reached, in the order they are tried: `direct` (a public wss endpoint, Noise
 * inside: cloud hosts and own servers), `lan`, `tailnet`, then `relay` (AFT-546: a Mac's relay
 * object on the auth Worker, which forwards only Noise ciphertext; shown "Relayed").
 */
export const MACHINE_ROUTES = ["direct", "lan", "tailnet", "relay"] as const;
export const MachineRoute = Schema.Literals(MACHINE_ROUTES);
export type MachineRoute = typeof MachineRoute.Type;

/** A route that failed is tried again only after this long, unless every route failed. */
export const ROUTE_FAILOVER_COOLDOWN_MS = 30 * 1000;

// ---------------------------------------------------------------- the direct endpoint (cloud hosts, own servers)

/**
 * The one path a cloud host's public endpoint answers: a WebSocket upgrade whose binary messages
 * carry the Noise IK handshake and then the encrypted transport. Every other request, and every
 * upgrade elsewhere, is dropped without an answer.
 */
export const DIRECT_NOISE_PATH = "/noise";
/** New connections one IP address may open per minute (each costs a handshake). */
export const DIRECT_CONNECTS_PER_IP_PER_MINUTE = 120;
/** Connections one IP address may hold open at once. */
export const DIRECT_SOCKETS_PER_IP = 16;
/** Handshakes in flight across every address. */
export const DIRECT_PENDING_MAX = 32;
/** The largest WebSocket message the endpoint takes (a Noise transport frame is at most 64 KiB + framing). */
export const DIRECT_WS_MAX_PAYLOAD = 128 * 1024;

// ---------------------------------------------------------------- health

/** `agent-sign-in`: the host's agents cannot sign in (Settings › Agent account); its text says the fix. */
export const HEALTH_NOTICE_KINDS = ["memory", "disk", "overload", "agent-sign-in"] as const;
export const HealthNoticeKind = Schema.Literals(HEALTH_NOTICE_KINDS);
export type HealthNoticeKind = typeof HealthNoticeKind.Type;
export const HealthNotice = Schema.Struct({
  kind: HealthNoticeKind,
  level: Schema.Literals(["warn", "critical"]),
  /** Ready to show: "Memory 93% used", "Disk 2.1 GB free", "Load 9.2 on 4 cores". */
  text: Schema.String,
});
export type HealthNotice = typeof HealthNotice.Type;

/** A machine's raw health, as its own server measures it (`GetHostHealth`). */
export const HostHealth = Schema.Struct({
  memTotal: Schema.Number,
  memFree: Schema.Number,
  /** The data volume's free and total bytes; null when the platform cannot say. */
  diskFree: Schema.NullOr(Schema.Number),
  diskTotal: Schema.NullOr(Schema.Number),
  /** 1-minute load average and the core count. */
  load1: Schema.Number,
  cores: Schema.Number,
  /** How the host's agents sign in (Settings › Agent account); absent from an older host. */
  agentAuth: Schema.optionalKey(AgentAuthSummary),
});
export type HostHealth = typeof HostHealth.Type;

/** Thresholds (plan-chosen): memory used, disk free, load per core. */
export const HEALTH_LIMITS = {
  memoryWarn: 0.9,
  memoryCritical: 0.97,
  diskWarnBytes: 5 * 1024 ** 3,
  diskCriticalBytes: 1024 ** 3,
  loadWarnPerCore: 1.5,
  loadCriticalPerCore: 3,
} as const;

// ---------------------------------------------------------------- the list

/**
 * Why a machine needs the owner before it can be used again (the link's final states), shown beside
 * its state: its identity changed, its access was removed, it signed out, it runs another version,
 * the clocks differ.
 */
export const MACHINE_PROBLEMS = ["identity-changed", "removed", "host-signed-out", "version-mismatch", "clock-skew"] as const;
export const MachineProblem = Schema.Literals(MACHINE_PROBLEMS);
export type MachineProblem = typeof MachineProblem.Type;

/**
 * A cloud host's lifecycle, as its control plane (the auth Worker, Cloud 3) reports it: `waking`
 * (created or being started), `running`, `asleep` (stopped to save cost, disk kept), `wake_failed`
 * (the apps offer a retry), `failed` (creation failed), `removing`.
 */
export const CLOUD_HOST_STATES = ["waking", "running", "asleep", "wake_failed", "failed", "removing"] as const;
export const CloudHostState = Schema.Literals(CLOUD_HOST_STATES);
export type CloudHostState = typeof CloudHostState.Type;

/** A spend limit reached on a cloud host's owner: new runs it covers wait until `resetsAt` (Unix s). */
export const CloudLimitReached = Schema.Struct({
  /** null: every member; else only this account's runs. */
  accountId: Schema.NullOr(Schema.String),
  period: Schema.Literals(["daily", "weekly", "monthly"]),
  limitUsd: Schema.Number,
  spentUsd: Schema.Number,
  resetsAt: Schema.Number,
});
export type CloudLimitReached = typeof CloudLimitReached.Type;

export const CloudHostStatus = Schema.Struct({
  state: CloudHostState,
  /** Why a wake or creation failed, in words the control plane chose. */
  detail: Schema.NullOr(Schema.String),
  limitsReached: Schema.Array(CloudLimitReached),
  /** The team that owns it, and pays for it (null or absent: the account itself). */
  teamId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Asleep and not to be woken now: its package's hours are used up, or the package ended (absent: it can be). */
  held: Schema.optionalKey(Schema.NullOr(Schema.Literals(["hours", "package"]))),
});
export type CloudHostStatus = typeof CloudHostStatus.Type;

export const Machine = Schema.Struct({
  /** The host id (this Mac's own too, once it has one; `this-mac` before). */
  id: Schema.String,
  kind: MachineKind,
  name: Schema.String,
  state: MachineState,
  /** The route the live connection runs over; null when none is up. */
  route: Schema.NullOr(MachineRoute),
  /** Every route this Mac knows for it, in the order they are tried. */
  routes: Schema.Array(MachineRoute),
  notices: Schema.Array(HealthNotice),
  /** A reached host's agent sign-in (its method and whether it works); absent when not known. */
  agentAuth: Schema.optionalKey(AgentAuthSummary),
  problem: Schema.NullOr(MachineProblem),
  /** When it was last reached from here (ISO); null: never. */
  lastSeenAt: Schema.NullOr(Schema.String),
  /**
   * False for a machine the account directory lists but this Mac has not connected to yet (a cloud
   * host or server signed in to the same account): "Connect" admits this Mac by its account.
   */
  connected: Schema.Boolean,
  /** Its link is being made: dialed, or up with nothing seen over it yet. Absent: not now. */
  connecting: Schema.optionalKey(Schema.Boolean),
  /** A cloud host: its lifecycle from the control plane (null for other machines, or when unknown). */
  cloud: Schema.optional(Schema.NullOr(CloudHostStatus)),
  /** AFT-627: what it last said it can run (kept while it is offline); absent: never said. */
  capabilities: Schema.optionalKey(MachineCapabilities),
});
export type Machine = typeof Machine.Type;

// ---------------------------------------------------------------- diagnosis

/** The stages, in order: this device → network → host → Aftermath on the host. */
export const DIAGNOSIS_STAGES = ["device", "network", "host", "aftermath"] as const;
export const DiagnosisStage = Schema.Literals(DIAGNOSIS_STAGES);
export type DiagnosisStage = typeof DiagnosisStage.Type;

export const StageResult = Schema.Struct({
  stage: DiagnosisStage,
  /** `skipped`: an earlier stage failed, so this one could not be checked. */
  status: Schema.Literals(["ok", "failed", "skipped"]),
  /** What was seen (ready to show). */
  text: Schema.String,
  /** What to do about it (failed stages only). */
  fix: Schema.optionalKey(Schema.String),
});
export type StageResult = typeof StageResult.Type;

/** A host key fingerprint: SHA-256 of the raw public key, as 8 groups of 4 (base32). */
export const IdentityChange = Schema.Struct({ saved: Schema.String, fresh: Schema.String });
export type IdentityChange = typeof IdentityChange.Type;

export const Diagnosis = Schema.Struct({
  machineId: Schema.String,
  at: Schema.String,
  stages: Schema.Array(StageResult),
  /** The host answered with another key than the one saved for it. */
  identity: Schema.NullOr(IdentityChange),
});
export type Diagnosis = typeof Diagnosis.Type;

// ---------------------------------------------------------------- own servers (pair link)

/**
 * An own server's pair link (printed by the server, shown as a QR code): its host id, Noise static,
 * public endpoint and a one-time claim code. `aftermath://server?h=<hostId>&k=<noisePub>&a=<host:port>&c=<code>`.
 * Pasting it (or scanning it) on a signed-in Mac admits that Mac and binds the server to its account;
 * the server itself never signs in.
 */
export const SERVER_PAIR_URL_PREFIX = "aftermath://server";
/** The claim code: this many base32 characters (shown as two groups of 4). */
export const SERVER_CLAIM_CODE_CHARS = 8;
/** A claim code is good this long after the server printed it. */
export const SERVER_CLAIM_TTL_MS = 30 * 60 * 1000;

export const ServerPairLink = Schema.Struct({ hostId: Schema.String, noisePub: Schema.String, address: Schema.String, port: Schema.Number, code: Schema.String });
export type ServerPairLink = typeof ServerPairLink.Type;

const B64URL_32 = /^[A-Za-z0-9_-]{43}$/;
const HOST_ID = /^[a-z2-7]{1,64}$/;
const CODE = /^[A-Z2-7]{8}$/;

/** Parses a pasted pair link (spaces and a dash in the code tolerated); undefined when it is not one. */
export const parseServerPairLink = (text: string): ServerPairLink | undefined => {
  const trimmed = text.trim();
  if (!trimmed.startsWith(`${SERVER_PAIR_URL_PREFIX}?`)) return undefined;
  const params = new URLSearchParams(trimmed.slice(SERVER_PAIR_URL_PREFIX.length + 1));
  const hostId = params.get("h") ?? "";
  const noisePub = params.get("k") ?? "";
  const endpoint = params.get("a") ?? "";
  const code = (params.get("c") ?? "").replace(/[\s-]/g, "").toUpperCase();
  const colon = endpoint.lastIndexOf(":");
  const address = colon > 0 ? endpoint.slice(0, colon).replace(/^\[|\]$/g, "") : "";
  const port = colon > 0 ? Number(endpoint.slice(colon + 1)) : Number.NaN;
  if (!HOST_ID.test(hostId) || !B64URL_32.test(noisePub) || !CODE.test(code)) return undefined;
  if (address === "" || address.length > 255 || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { hostId, noisePub, address, port, code };
};

export const serverPairLinkText = (l: ServerPairLink): string => {
  const a = l.address.includes(":") ? `[${l.address}]:${l.port}` : `${l.address}:${l.port}`;
  return `${SERVER_PAIR_URL_PREFIX}?${new URLSearchParams({ h: l.hostId, k: l.noisePub, a, c: l.code }).toString()}`;
};

// ---------------------------------------------------------------- the directory row of a direct host

/**
 * How a cloud host or own server names its direct endpoint in the account directory (its row's
 * `routes`): `wss://<address>:<port>/noise?kind=<cloud|server>`, instead of the loopback LAN
 * address its LAN listener has there. Macs keep their `host:port` routes.
 */
export const directoryRouteText = (r: { readonly address: string; readonly port: number; readonly kind: "cloud" | "server" }): string =>
  `wss://${r.address.includes(":") ? `[${r.address}]` : r.address}:${r.port}${DIRECT_NOISE_PATH}?kind=${r.kind}`;

/** A directory route naming a direct endpoint, else undefined (a Mac's `host:port`). */
export const parseDirectoryRoute = (text: string): { readonly address: string; readonly port: number; readonly kind: "cloud" | "server" } | undefined => {
  const m = /^wss?:\/\/(\[[^\]]+\]|[^:/?#\s]+)(?::(\d+))?(\/[^?#]*)?(?:\?kind=(cloud|server))?$/.exec(text.trim());
  if (m === null) return undefined;
  const port = m[2] === undefined ? 443 : Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { address: m[1]!.replace(/^\[|\]$/g, ""), port, kind: m[4] === "cloud" ? "cloud" : "server" };
};

// ---------------------------------------------------------------- errors

/**
 * Connecting to a machine did not finish: `not-signed-in` (this Mac has no account), `unreachable`
 * (no route answered), `refused` (the host dropped the handshake: another account, a used or expired
 * code, a removed device), `identity-changed` (the directory's key differs from the one saved),
 * `invalid-link` (not a pair link), `asleep` (a cloud host that is not awake: wake it first; nothing
 * dials a sleeping host).
 */
/** `no-hours`, `no-package`: the cloud host's package has none left, or it ended. */
/** `update-required` (Cloud 4d): a team's host refused this app, below the team's minimum version. */
export const MACHINE_CONNECT_FAILURES = ["not-signed-in", "unreachable", "refused", "identity-changed", "invalid-link", "asleep", "update-required", "no-hours", "no-package"] as const;
export class MachineConnectFailed extends Schema.TaggedError<MachineConnectFailed>()("MachineConnectFailed", {
  reason: Schema.Literals(MACHINE_CONNECT_FAILURES),
}) {}

/**
 * Creating or removing a cloud host did not finish: `not-signed-in` (this Mac has no account),
 * `not-set-up` (the account server has no cloud provider), `refused` (not allowed, or too many
 * hosts), `provider` (the provider failed; `message` says how, in the control plane's words).
 */
export const CLOUD_HOST_FAILURES = ["not-signed-in", "not-set-up", "refused", "provider"] as const;
export class CloudHostFailed extends Schema.TaggedError<CloudHostFailed>()("CloudHostFailed", {
  reason: Schema.Literals(CLOUD_HOST_FAILURES),
  message: Schema.String,
}) {}

/** Cloud 3: what the account's (or a team's) cloud hosts used since `from` (`GET /cloud/usage`). */
export const CloudUsage = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  total: Schema.Struct({ hours: Schema.Number, asleepHours: Schema.Number, storageGbHours: Schema.Number, usd: Schema.Number }),
  hosts: Schema.Array(Schema.Struct({ hostId: Schema.String, name: Schema.String, hours: Schema.Number, asleepHours: Schema.Number, storageGbHours: Schema.Number, usd: Schema.Number })),
  members: Schema.Array(Schema.Struct({ accountId: Schema.String, usd: Schema.Number, models: Schema.Array(Schema.Struct({ model: Schema.String, usd: Schema.Number })) })),
  models: Schema.Array(Schema.Struct({ model: Schema.String, usd: Schema.Number })),
  limits: Schema.Array(
    Schema.Struct({
      accountId: Schema.NullOr(Schema.String),
      period: Schema.Literals(["daily", "weekly", "monthly"]),
      limitUsd: Schema.Number,
      spentUsd: Schema.Number,
      resetsAt: Schema.Number,
      reached: Schema.Boolean,
    }),
  ),
});
export type CloudUsage = typeof CloudUsage.Type;

/** A cloud host's hardware: `standard` 4 vCPU / 8 GB, `large` 8 vCPU / 16 GB. */
export const CLOUD_SIZES = ["standard", "large"] as const;
export const CloudSize = Schema.Literals(CLOUD_SIZES);
export type CloudSize = typeof CloudSize.Type;

/** What a size's package gives and costs, in US cents (`GET /cloud/billing`). */
export const CloudOffer = Schema.Struct({
  monthCents: Schema.Number,
  /** Hours its host may be up in a month, however many agents work in them. */
  hours: Schema.Number,
  /** Agents at once. */
  agents: Schema.Number,
  /** What is added when the hours run out, and its price. */
  addHours: Schema.Number,
  addCents: Schema.Number,
  /** The most a month costs in all. */
  maxCents: Schema.Number,
});
export type CloudOffer = typeof CloudOffer.Type;

/** A package someone has: a month of one cloud host. */
export const CloudPackage = Schema.Struct({
  id: Schema.String,
  size: CloudSize,
  /** What the app that bought it was answered (`BuyCloudPackage`). */
  purchase: Schema.String,
  /** The host it runs; null: none (yet, or it was removed). */
  hostId: Schema.NullOr(Schema.String),
  /** False: it ended, or it isn't paid. */
  active: Schema.Boolean,
  /** The card was refused for this month: tried again for a few days. */
  pastDue: Schema.Boolean,
  /** When the month ends, epoch seconds. */
  renewsAt: Schema.Number,
  /** It ends then instead of renewing. */
  cancels: Schema.Boolean,
  /** The smaller package it becomes then. */
  nextSize: Schema.NullOr(CloudSize),
  hoursLeft: Schema.Number,
  /** The most a month costs is reached: hours cost nothing more until it renews. */
  free: Schema.Boolean,
  /** The hours that can be added now. */
  adds: Schema.Array(Schema.Struct({ hours: Schema.Number, cents: Schema.Number })),
  /** Hours are added by themselves when they run out; null: not offered here. */
  autoAdd: Schema.NullOr(Schema.Boolean),
  cardLast4: Schema.NullOr(Schema.String),
  cardRefused: Schema.Boolean,
  /** A payment being made; `url`: where to finish it in the browser. */
  paying: Schema.NullOr(Schema.Struct({ kind: Schema.Literals(["hours", "auto", "change"]), hours: Schema.Number, cents: Schema.Number, url: Schema.NullOr(Schema.String) })),
});
export type CloudPackage = typeof CloudPackage.Type;

/** The packages sold, and the ones the account (or a team) has (`GET /cloud/billing`). */
export const CloudBilling = Schema.Struct({
  /** False: this account server sells nothing and holds no host back. */
  on: Schema.Boolean,
  /** False: it can make no host either, so nothing offers one. Absent from an older account server. */
  setUp: Schema.optional(Schema.Boolean),
  /** The team whose packages these are (null or absent: the account's own). */
  teamName: Schema.optional(Schema.NullOr(Schema.String)),
  canPay: Schema.Boolean,
  /** Hosts it has (or paid for) and may have. */
  hosts: Schema.Number,
  hostsMax: Schema.Number,
  offers: Schema.Struct({ standard: Schema.optional(CloudOffer), large: Schema.optional(CloudOffer) }),
  /** Whether hours can be added by themselves here. */
  autoAdd: Schema.Boolean,
  packages: Schema.Array(CloudPackage),
});
export type CloudBilling = typeof CloudBilling.Type;

/** What can be done to a package (`ChangeCloudPackage`). */
export const CloudPackageChange = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("hours"), hours: Schema.Number }),
  /** Larger now, for the difference; smaller from the next month. */
  Schema.Struct({ kind: Schema.Literal("size"), size: CloudSize }),
  Schema.Struct({ kind: Schema.Literal("cancel"), cancel: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("auto"), on: Schema.Boolean }),
  /** Another card: `url` is the page to give it on. */
  Schema.Struct({ kind: Schema.Literal("card") }),
]);
export type CloudPackageChange = typeof CloudPackageChange.Type;

/** `paid` (or done), `pending` (the answer is still out), `action`: finish it at `url`, `declined`: the card was refused. */
export const CloudChangeResult = Schema.Struct({ outcome: Schema.Literals(["paid", "pending", "action", "declined"]), url: Schema.NullOr(Schema.String) });
export type CloudChangeResult = typeof CloudChangeResult.Type;

// ---------------------------------------------------------------- copy (plan-chosen; owner may reword)

export const MACHINES_COPY = {
  title: "Machines",
  note: "Every machine Aftermath can use. Routes are picked automatically and switch when one stops working.",
  yours: "Your machines",
  loading: "Reading your machines…",
  add: "Add a machine",
  addShort: "Add",
  /** The ways to add one, shown while there is only this Mac. */
  ways: {
    mac: { label: "Another Mac", note: "Sign in to Aftermath on it" },
    server: { label: "Your own server", note: "Any Linux server over SSH, such as InstaBox" },
  },
  cancel: "Cancel",
  addTitle: "Add a machine",
  kinds: { "this-mac": "This Mac", mac: "Mac", cloud: "Cloud host", server: "Own server" },
  states: { working: "Working", waiting: "Waiting for you", done: "Online", asleep: "Asleep", offline: "Offline", unknown: "Unknown" },
  stateHints: {
    asleep: "Asleep to save cost. Opening it wakes it (a few minutes).",
    unknown: "Not reached from here yet.",
    offline: "Reached before, not reachable now.",
  },
  routes: { direct: "Direct · Noise", lan: "LAN", tailnet: "Tailscale", relay: "Relayed · Noise" },
  noRoute: "Not connected",
  problems: {
    "identity-changed": "Its identity changed",
    removed: "This Mac's access was removed",
    "host-signed-out": "It signed out",
    "version-mismatch": "Runs another version of Aftermath",
    "clock-skew": "Clocks differ by more than 30 s",
  },
  lastSeen: "Last seen {date}",
  never: "Never reached from here",
  open: "Open",
  connect: "Connect",
  connecting: "Connecting…",
  diagnose: "Check the connection",
  forget: "Forget",
  remove: "Remove",
  /** AFT-627: probes what the machine can run again. */
  refreshCapabilities: "Check what it can run",
  refreshed: "Checked what {name} can run.",
  notConnectedYet: "Signed in to your account · not connected from this Mac yet",
  addOptions: {
    cloud: { label: "Aftermath Cloud", note: "A computer we run for you. It works while this Mac is closed." },
    server: { label: "Own server", note: "A Linux server running the Aftermath image. Paste the link it printed, or scan its QR code." },
    mac: { label: "Another Mac", note: "A Mac on this network or your tailnet with remote access turned on." },
  },
  /** The purchase window, the same wherever Aftermath Cloud is picked. */
  cloudBuy: {
    eyebrow: "Aftermath Cloud",
    close: "Close",
    hostName: "Aftermath Cloud",
    from: "From {price} a month",
    pick: {
      title: ["Close your Mac.", "Your agents keep working"],
      together: "Claude, Codex and Antigravity at the same time",
      hours: "{n} agents working together use 1 hour, not {n}",
      phone: "Follow and reply from your iPhone",
      sizes: { standard: "Standard", large: "Large" },
      month: "a month",
      agents: "{n} agents at once",
      hoursMonth: "{n} hours a month",
      everyDay: "About {n} hours every day",
      auto: "Add hours when they run out",
      autoOn: "{hours} hours for {price}. Never more than {max} a month in all",
      autoOff: "Off. Your agents pause until you add hours",
      start: "Start for {price} a month",
      startFree: "Create cloud host",
      opening: "Opening the payment page",
      creating: "Creating your cloud host",
      fine: "Storage included. Renews every month, cancel any time",
      full: { title: "You already have {n} cloud hosts.", note: "Remove one in Machines to add another." },
      failed: { title: "The payment page didn’t open.", note: "You haven’t paid anything. Try again in a minute." },
      askOwner: { title: "You can’t buy this for your organization.", note: "Ask an owner to add it." },
      unavailable: { title: "Aftermath Cloud isn’t available right now.", note: "Check that you’re signed in and online, then try again." },
    },
    pay: {
      title: "Finish paying in your browser",
      note: "Your cloud host starts as soon as you’ve paid.",
      package: "Package",
      agents: "Agents at once",
      hours: "Hours every month",
      total: "Pay today, then every month",
      waiting: "Waiting for your payment",
      again: "Open the payment page again",
      change: "Change package",
    },
    start: {
      title: "Your cloud host is starting",
      note: "It can take a few minutes. Then you connect your agents.",
      package: "{size} package",
      paid: "Paid, {price}",
      host: "Starting your cloud host",
      agents: "Connect your agents",
      agentsNote: "With the accounts you already have",
      keep: "Keep working on this Mac",
      tell: "We tell you when it’s ready",
      failed: "Your cloud host didn’t start",
      failedNote: "You can try again in Machines.",
      machines: "Open Machines",
      ready: "Your cloud host is ready. Connect your agents to start.",
    },
    agents: {
      title: "Connect your agents",
      note: "Use the accounts you already have. One is enough to start.",
      /** For a message that waits: the agent it was written to. */
      one: "Connect {agent}",
      oneNote: "Your thread starts right after. You can add the others later.",
      later: "I’ll do this later",
      with: { claude: "With your Claude account", codex: "With your ChatGPT account", antigravity: "With your Google account" },
      labels: { claude: "Claude", codex: "Codex", antigravity: "Antigravity" },
      signIn: "Sign in",
      connected: "Connected",
      starting: "Opening the sign-in page",
      /** `{page}`: `page`, a link to the sign-in page. */
      page: "the page",
      paste: "Paste the code from {page}",
      pasteLabel: "Paste the code",
      connect: "Connect",
      device: "Type this code on {page}",
      finishing: "Finish signing in on {page}",
      safe: "Your sign-ins stay on your cloud host",
      first: "Start the first thread",
      done: "Done",
    },
    ready: { title: "Ready to work", note: "You can close your Mac any time." },
    promo: { title: "Close your Mac. Your agents keep working", note: "A computer we run for you. It wakes for work and sleeps when there is none.", add: "Add Aftermath Cloud" },
    scene: {
      label: "Your Mac is closed. Agents on your cloud host finish their threads, and your iPhone tells you when one is ready",
      mac: "Your Mac",
      closed: "Closed",
      host: "Cloud host",
      working: "Working",
      project: "atlas-web",
      agents: "{n} agents",
      more: "3 more agents working",
      ready: "Ready for review",
      phone: "iPhone",
    },
    /** The same scene once something is bought: what is true at that step. */
    live: {
      agents: "{n} agents at once",
      free: "Free",
      more: "{n} more free",
      pay: { mac: "On", cloud: "Not started yet", job: "Starts after you pay" },
      start: { mac: "Stays free to use", cloud: "Starting", job: "Starts when the host is up" },
      failed: { mac: "Stays free to use", cloud: "Didn’t start", job: "Not started" },
      connect: { mac: "Stays free to use", cloud: "Online", job: "Waits for {agent}", anyAgent: "an agent" },
      ready: { mac: "You can close it", cloud: "Online", job: "Ready to start" },
    },
  },
  cloudFailures: {
    "not-signed-in": "Sign in on this Mac first: cloud hosts belong to your account.",
    "not-set-up": "Cloud hosts are not available on this account server yet.",
    refused: "{message}",
    provider: "It didn’t work: {message}",
  },
  removeDialog: {
    title: "Remove {name}?",
    body: "It leaves this list and your account's other devices. Its files and threads stay on it. If Aftermath is still signed in to your account there, it adds itself back.",
    action: "Remove {name}",
    busy: "Removing…",
    done: "{name} is removed.",
    failed: "{name} could not be removed. Check your internet connection and try again.",
  },
  forgetDialog: {
    title: "Forget {name}?",
    body: "Its files and threads stay on {name}. To use it here again, pair it once more.",
    action: "Forget {name}",
    busy: "Forgetting…",
    done: "{name} is forgotten.",
    failed: "{name} could not be forgotten. Try again.",
  },
  removeCloud: "Remove",
  removeCloudDialog: {
    title: "Remove this cloud host?",
    body: "{name} and everything on it are deleted: its projects, threads and secrets. This can't be undone.",
    push: "Work that isn't pushed yet is lost. Push the branches you want to keep first.",
    action: "Remove host",
    busy: "Removing…",
    done: "{name} is being removed.",
  },
  removeCloudFailed: "It wasn't removed. {message}",
  sleepCloud: "Sleep",
  sleepCloudDialog: {
    title: "Put {name} to sleep?",
    body: "Agents working on it stop. Its files and threads are kept. An automation due there still wakes it.",
    action: "Sleep",
    busy: "Asking…",
    done: "{name} is going to sleep. It can take a few minutes.",
  },
  sleepCloudFailed: "It wasn't put to sleep. {message}",
  /** What agents that use an API key spent on models, and its limits. */
  spend: {
    month: "Model spend this month: {spent}",
    monthOf: "Model spend this month: {spent} of {limit}",
    note: "Only for agents that use an API key, not a Claude account.",
    noLimit: "No limit set.",
    set: "Set a limit",
    change: "Change limit",
    title: "Model spend limit",
    explain: "At a limit, new runs on your cloud hosts wait until it resets. Runs already going finish.",
    periods: { daily: "Per day", weekly: "Per week", monthly: "Per month" },
    none: "No limit",
    save: "Save",
    cancel: "Cancel",
    invalid: "Type an amount in dollars, or leave it empty.",
    failed: "The limit could not be saved. Try again.",
    reached: "Model spend limit reached: {spent} of {limit}",
    reachedNote: "New runs on your cloud hosts wait until {date}.",
  },
  /** The package someone has: its hours, and adding to them. */
  package: {
    title: "Aftermath Cloud",
    teamTitle: "{team} on Aftermath Cloud",
    sizes: { standard: "Standard", large: "Large" },
    line: "{size} package, {price} a month{who}. {when}",
    paidBy: ", paid by {team}",
    renews: "Renews {date}.",
    ends: "Ends {date}.",
    becomes: "Becomes {size} on {date}.",
    ended: "It ended. Your cloud host is asleep.",
    left: "{n} hours left",
    leftOne: "1 hour left",
    of: "of {n} this month, {agents} agents at once",
    added: "{n} added hours included, {agents} agents at once",
    free: "You reached {max} this month. More hours cost nothing until {date}.",
    change: "Change package",
    add: "Add hours",
    keep: "Keep package",
    buyAgain: "Pick a package",
    auto: "Add hours when they run out",
    autoOn: "{hours} hours for {price}. Never more than {max} a month in all.",
    autoOff: "Off. Your agents pause until you add hours.",
    askTitle: "Need more hours?",
    ask: "Ask an owner of your organization to add them.",
    asleep: "Your cloud host is asleep.",
    asleepNote: "Add hours to go on now, or wait until {date}.",
    asleepAsk: "It goes on {date}.",
    paying: "Finish paying {price} in your browser.",
    payingHours: "The {n} hours show up here as soon as you have.",
    payingChange: "Your package changes as soon as you have.",
    openAgain: "Open again",
    declined: "Your card was declined.",
    declinedHours: "We could not add {n} hours for {price}.",
    declinedMonth: "Pay {price} for this month to keep your cloud host.",
    updateCard: "Update card",
    failed: "That didn’t work. Nothing was charged.",
    hoursAdded: "{n} hours added.",
    changed: "You have the {size} package now.",
    changesLater: "You get the {size} package on {date}.",
    addDialog: {
      title: "Add hours",
      note: "They stay until you use them.",
      hours: "{n} hours",
      days: "About {n} more days",
      card: "Card ending in {last4}",
      cancel: "Cancel",
      action: "Add {n} hours for {price}",
    },
    changeDialog: {
      title: "Change package",
      stay: "Your {n} hours stay.",
      now: "Yours now",
      difference: "Pay the difference today",
      then: "Then {price} a month from {date}",
      later: "From {date}",
      laterNote: "{price} a month. Until then you keep {size}.",
      cancelPackage: "Cancel package",
      notNow: "Not now",
      action: "Change to {size}",
    },
    cancelDialog: {
      title: "Cancel your package?",
      note: "You can use it until {date}.",
      sleeps: "Your cloud host goes to sleep",
      deleted: "Its files are deleted. We email you first",
      action: "Cancel package",
      keep: "Keep it",
      done: "Your package ends {date}.",
      kept: "Your package renews {date}.",
      /** A month that was not paid. */
      unpaid: { note: "This month isn’t paid, so it ends now. You pay nothing more.", now: "Now", done: "Your package has ended." },
    },
  },
  serverLinkLabel: "Pair link",
  serverLinkPlaceholder: "aftermath://server?h=…",
  serverLinkInvalid: "That isn't a server pair link. Copy the whole line that starts with aftermath://server",
  connectFailures: {
    "not-signed-in": "Sign in on this Mac first: the server is bound to your account.",
    unreachable: "Couldn't reach it. Check the connection to see where it stops.",
    refused: "It refused this Mac: the code may be used or expired, or it belongs to another account.",
    "identity-changed": "Its identity changed. Compare the fingerprints before trusting it again.",
    "invalid-link": "That isn't a server pair link.",
    asleep: "It's asleep. Wake it first.",
    "no-hours": "This month's hours are used up. Add hours to wake it.",
    "no-package": "Its package ended. Pick a package to wake it.",
    "update-required": "Your team needs a newer Aftermath. Update Aftermath to use the team's machines.",
  },
  cloud: {
    wake: "Wake",
    retry: "Try again",
    states: { waking: "Waking", starting: "Starting", running: "Online", asleep: "Asleep", wake_failed: "Didn’t wake", failed: "Not created", removing: "Being removed", hours: "No hours left", package: "No package", paused: "Runs paused" },
    ready: "Ready in a few minutes",
    opens: "Opens in a few minutes",
    wakeFailed: "It didn’t wake.",
    createFailed: "Its first start did not finish.",
    createFailedNote: "Remove it and create it again.",
    remove: "Remove",
    noHours: "This month’s hours are used up.",
    noHoursAdd: "Add {hours} hours for {price} and it wakes. They renew {date}.",
    noHoursAsk: "They renew {date}. An owner of your organization can add some now.",
    noPackage: "Its package ended.",
    noPackageNote: "Pick a package to wake it. Its files are still there.",
    limitMember: "A member’s model spend limit is reached. Their new runs wait until {date}.",
  },
  diagnosis: {
    title: "Connection check",
    stages: { device: "This device", network: "Network", host: "Host", aftermath: "Aftermath on the host" },
    run: "Check again",
    running: "Checking…",
    hide: "Hide",
    failed: "The check could not run. Try again.",
    /** Each step as a sentence: it works, or where it stops. */
    ok: { device: "This Mac is online", network: "{name} is on a network this Mac reaches", host: "{name} answers", aftermath: "Aftermath runs on {name}" },
    bad: { device: "This Mac is offline", network: "This Mac can't reach {name}", host: "{name} doesn't answer", aftermath: "Aftermath on {name} can't be used" },
    identityTitle: "The host's identity changed",
    identityNote: "The key it answers with is not the one saved here. If you did not reinstall or reset it, someone may be in between.",
    saved: "Saved",
    fresh: "Now",
    trust: "Forget and connect again",
  },
} as const;

// ---------------------------------------------------------------- RPCs

export const MachineRpcs = RpcGroup.make(
  /** Every machine, at once and on every change. Never opens a connection (a cloud host is not woken). */
  Rpc.make("WatchMachines", { payload: {}, success: Schema.Array(Machine), error: DbError, stream: true }),
  /** Runs the staged check for one machine. A cloud host that is not awake is not dialed (the check says so). */
  Rpc.make("DiagnoseMachine", { payload: { machineId: Schema.String }, success: Diagnosis, error: Schema.Union([NotFound, DbError]) }),
  /** Admits this Mac to a machine the account directory lists (a cloud host or server on the same account). */
  Rpc.make("ConnectMachine", { payload: { machineId: Schema.String }, error: Schema.Union([NotFound, MachineConnectFailed, DbError]) }),
  /**
   * Cloud 3: wakes a sleeping cloud host (or retries a failed wake) through its control plane. A
   * person opening it is the only thing that wakes a host; nothing in the background does.
   */
  Rpc.make("WakeMachine", { payload: { machineId: Schema.String }, error: Schema.Union([NotFound, MachineConnectFailed, DbError]) }),
  /** Puts a running cloud host to sleep now, whatever runs on it; answered before it is asleep. */
  Rpc.make("SleepCloudHost", { payload: { machineId: Schema.String }, error: Schema.Union([NotFound, CloudHostFailed, DbError]) }),
  /** Cloud 3: creates a cloud host for this Mac's account (one click); answers its host id. */
  Rpc.make("CreateCloudHost", { payload: { name: Schema.String, size: Schema.optional(CloudSize) }, success: Schema.Struct({ machineId: Schema.String }), error: Schema.Union([CloudHostFailed, DbError]) }),
  /** The cloud packages (a team's, with `teamId`) and what is sold; null when not available. */
  Rpc.make("GetCloudBilling", { payload: { teamId: Schema.optional(Schema.String) }, success: Schema.NullOr(CloudBilling), error: DbError }),
  /**
   * A payment page for a package: the app opens its `url` in the browser. Once paid, the package with
   * this `purchase` is there, and its host, called `name`; `hostId`: for a host whose package ended.
   */
  Rpc.make("BuyCloudPackage", {
    payload: {
      size: CloudSize,
      autoAdd: Schema.Boolean,
      name: Schema.optional(Schema.String),
      hostId: Schema.optional(Schema.String),
      teamId: Schema.optional(Schema.String),
    },
    success: Schema.Struct({ url: Schema.String, purchase: Schema.String }),
    error: Schema.Union([CloudHostFailed, DbError]),
  }),
  /** Adds hours, changes, cancels or keeps a package, or asks for another card. */
  Rpc.make("ChangeCloudPackage", { payload: { packageId: Schema.String, change: CloudPackageChange }, success: CloudChangeResult, error: Schema.Union([CloudHostFailed, DbError]) }),
  /** Cloud 3: removes a cloud host and its disk at the provider (owners and admins). */
  Rpc.make("RemoveCloudHost", { payload: { machineId: Schema.String }, error: Schema.Union([NotFound, CloudHostFailed, DbError]) }),
  /**
   * Takes another Mac or an own server off this Mac's list: its row in the account's directory goes
   * (so it leaves the account's other devices too) and this Mac forgets it. Nothing on that machine
   * changes; while Aftermath runs there signed in to the account it lists itself again.
   */
  Rpc.make("RemoveMachine", { payload: { machineId: Schema.String }, error: Schema.Union([NotFound, MachineConnectFailed, DbError]) }),
  /** Cloud 3: this account's cloud usage this month and its spend limits; null when not available. */
  Rpc.make("GetCloudUsage", { payload: {}, success: Schema.NullOr(CloudUsage), error: DbError }),
  /** Cloud 3: sets (or, with null, removes) one of this account's spend limits. */
  Rpc.make("SetCloudLimit", {
    payload: { period: Schema.Literals(["daily", "weekly", "monthly"]), usd: Schema.NullOr(Schema.Number) },
    error: Schema.Union([CloudHostFailed, DbError]),
  }),
  /** Own server: the pasted or scanned pair link; answers the server's host id once this Mac is admitted. */
  Rpc.make("AddServer", { payload: { link: Schema.String }, success: Schema.Struct({ machineId: Schema.String }), error: Schema.Union([MachineConnectFailed, DbError]) }),
  /** Any signed device (`open`): this machine's memory, disk and load. */
  Rpc.make("GetHostHealth", { payload: {}, success: HostHealth, error: DbError }),
  /** AFT-627, any signed device (`open`): what this machine can run (cached; free test slots read now). */
  Rpc.make("GetHostCapabilities", { payload: {}, success: MachineCapabilities, error: DbError }),
  /** AFT-627: probes a machine's capabilities again (this Mac's at once; another's over its live link). */
  Rpc.make("RefreshMachineCapabilities", { payload: { machineId: Schema.String }, error: Schema.Union([NotFound, DbError]) }),
  /** AFT-627: which machines may run each of a project's columns (the default: this Mac for all). */
  Rpc.make("GetProjectPlacement", { payload: { projectId: Schema.String }, success: ProjectPlacement, error: Schema.Union([NotFound, DbError]) }),
  /** AFT-627: sets one column's placement; answers the project's placement. */
  Rpc.make("SetProjectPlacement", {
    payload: { projectId: Schema.String, column: PlacementColumn, placement: ColumnPlacement },
    success: ProjectPlacement,
    error: Schema.Union([NotFound, DbError]),
  }),
  /** Sets one board column's placement by column id (built-in stage or custom column id; null clears a custom override). */
  Rpc.make("SetColumnPlacement", {
    payload: {
      projectId: Schema.String,
      columnId: Schema.String.check(Schema.isMaxLength(COLUMN_PLACEMENT_ID_MAX)),
      placement: Schema.NullOr(ColumnPlacement),
    },
    success: ProjectPlacement,
    error: Schema.Union([NotFound, DbError]),
  }),
  /** AFT-629: places one merge check (its `merge.checks` entry) on its own; null: it follows the Merge column again. */
  Rpc.make("SetMergeCheckPlacement", {
    payload: { projectId: Schema.String, check: Schema.String.check(Schema.isMaxLength(MERGE_CHECK_KEY_MAX)), placement: Schema.NullOr(ColumnPlacement) },
    success: ProjectPlacement,
    error: Schema.Union([NotFound, DbError]),
  }),
  /**
   * AFT-629, the owner's own devices: runs one merge check on this machine as a runner, in a scratch
   * tree of the commit `sha` (from its cache of `repoKey`, or the `bundle` sent: base64 of a git
   * bundle of `sha`'s HEAD). The project's machine keeps the merge; only the outcome comes back.
   */
  Rpc.make("RunMergeCheck", {
    payload: {
      repoKey: Schema.String.check(Schema.isMaxLength(128)),
      sha: Schema.String.check(Schema.isMaxLength(64)),
      bundle: Schema.NullOr(Schema.String),
      dir: Schema.String.check(Schema.isMaxLength(512)),
      command: Schema.String.check(Schema.isMaxLength(MERGE_CHECK_KEY_MAX * 2)),
      env: Schema.Record(Schema.String, Schema.String),
      packageManager: Schema.String.check(Schema.isMaxLength(16)),
      timeoutMs: Schema.Number,
    },
    success: RunnerCheckResult,
    error: DbError,
  }),
);

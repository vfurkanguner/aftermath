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
export const DIRECT_CONNECTS_PER_IP_PER_MINUTE = 30;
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
/** `balance-empty`: the prepaid cloud balance does not cover an hour of the machine. */
/** `update-required` (Cloud 4d): a team's host refused this app, below the team's minimum version. */
export const MACHINE_CONNECT_FAILURES = ["not-signed-in", "unreachable", "refused", "identity-changed", "invalid-link", "asleep", "update-required", "balance-empty"] as const;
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
  /** What the hosts' time and disks cost the account, in US cents (absent: an older control plane). */
  charges: Schema.optional(
    Schema.Struct({
      cents: Schema.Number,
      hosts: Schema.Array(Schema.Struct({ hostId: Schema.String, name: Schema.String, hours: Schema.Number, hourCents: Schema.Number, diskCents: Schema.Number })),
    }),
  ),
});
export type CloudUsage = typeof CloudUsage.Type;

/** A cloud host's hardware: `standard` 4 vCPU / 8 GB, `large` 8 vCPU / 16 GB. */
export const CLOUD_SIZES = ["standard", "large"] as const;
export const CloudSize = Schema.Literals(CLOUD_SIZES);
export type CloudSize = typeof CloudSize.Type;

const CloudPrice = Schema.Struct({ hourCents: Schema.Number, monthCents: Schema.NullOr(Schema.Number) });
/** The account's prepaid cloud balance and what things cost, in US cents (`GET /cloud/billing`). */
export const CloudBilling = Schema.Struct({
  /** False: this account server takes no payments and holds no host back. */
  on: Schema.Boolean,
  /** The team whose balance this is (null or absent: the account's own). */
  teamName: Schema.optional(Schema.NullOr(Schema.String)),
  canPay: Schema.Boolean,
  balanceCents: Schema.Number,
  prices: Schema.Struct({ standard: Schema.optional(CloudPrice), large: Schema.optional(CloudPrice) }),
  diskDayCents: Schema.Number,
  topUp: Schema.Struct({ choices: Schema.Array(Schema.Number) }),
  /** Automatic top-up: what it adds at once and at most in a month (null: off); null or absent: not offered. */
  auto: Schema.optional(Schema.NullOr(Schema.Struct({ cents: Schema.Number, monthCents: Schema.NullOr(Schema.Number) }))),
});
export type CloudBilling = typeof CloudBilling.Type;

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
    server: { label: "Your own server", note: "Over SSH, with your own keys" },
    cloud: { label: "Cloud host", note: "Runs agents while your Mac sleeps" },
  },
  cancel: "Cancel",
  addTitle: "Add a machine",
  kinds: { "this-mac": "This Mac", mac: "Mac", cloud: "Cloud host", server: "Own server" },
  states: { working: "Working", waiting: "Waiting for you", done: "Online", asleep: "Asleep", offline: "Offline", unknown: "Unknown" },
  stateHints: {
    asleep: "Asleep to save cost. Opening it wakes it (about a minute).",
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
    cloud: { label: "Cloud host", note: "A managed machine that keeps working while this Mac is closed." },
    server: { label: "Own server", note: "A Linux server running the Aftermath image. Paste the link it printed, or scan its QR code." },
    mac: { label: "Another Mac", note: "A Mac on this network or your tailnet with remote access turned on." },
  },
  cloudPlaceholder: "Cloud hosts are not available yet. When they are, one click here makes one for you.",
  cloudCreate: {
    nameLabel: "Name",
    namePlaceholder: "My cloud host",
    create: "Create",
    creating: "Creating…",
    sizeLabel: "Size",
    sizes: { standard: { label: "Standard", specs: "4 vCPU, 8 GB" }, large: { label: "Large", specs: "8 vCPU, 16 GB" } },
    price: "{hour} an hour while it is awake",
    priceCap: "at most {month} a month",
    priceDisk: "{day} a day for its disk",
    needsBalance: "Your cloud balance is {balance}. Add to it to create this machine.",
    help: "It sleeps when nobody uses it, then costs only its disk, and wakes when you open it, in about a minute. Agents there use your own Anthropic API key: add it in a project's Environment.",
    failures: {
      "not-signed-in": "Sign in on this Mac first: cloud hosts belong to your account.",
      "not-set-up": "Cloud hosts are not available on this account server yet.",
      refused: "It wasn't created: {message}",
      provider: "It wasn't created: {message}",
    },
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
  removeCloudFailed: "It wasn't removed: {message}",
  usage: {
    title: "Cloud usage",
    note: "This month, for your account's cloud hosts. Model spend is what your own API key spent.",
    running: "Running",
    asleep: "Asleep (disk only)",
    storage: "Disk",
    spend: "Model spend",
    hours: "{n} h",
    gbHours: "{n} GB·h",
    limitsTitle: "Spend limits",
    limitsNote: "When one is reached, new runs wait until it resets (UTC). Runs already going finish.",
    periods: { daily: "Per day", weekly: "Per week", monthly: "Per month" },
    noLimit: "No limit",
    save: "Save",
    reached: "Reached",
    spentOf: "${spent} of ${limit}",
    unavailable: "Usage is not available (sign in, or cloud hosts are not set up).",
  },
  balance: {
    title: "Cloud balance",
    teamTitle: "Cloud balance of {team}",
    note: "Cloud machines use it by the started hour. When it runs out they go to sleep, and 30 days later they are deleted with their files. We email you first.",
    left: "Balance",
    month: "Used this month",
    monthDetail: "{hours} machine hours, {disk} for disks",
    add: "Add",
    addAmount: "Add {amount}",
    opened: "Finish paying in your browser. The balance updates here by itself.",
    added: "{amount} added to your cloud balance.",
    failed: "The payment page didn't open: {message}",
    askPayer: "Someone who manages billing can add to it.",
    auto: {
      title: "Add {amount} automatically",
      off: "When the balance runs low, from a card you save",
      on: "When the balance runs low, at most {limit} a month",
      limit: "Monthly limit",
      explain: "You pay {amount} now, and Stripe saves your card. If it is declined later, this turns off and we email you.",
      change: "Change limit",
      pay: "Continue to payment",
      save: "Save",
      cancel: "Cancel",
      range: "From {amount} to $2,000",
      failed: "That didn't work: {message}",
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
    "balance-empty": "Your cloud balance doesn't cover an hour of it. Add to the balance below, then wake it.",
    "update-required": "Your team needs a newer Aftermath. Update Aftermath to use the team's machines.",
  },
  cloud: {
    wake: "Wake",
    retry: "Try again",
    states: { waking: "Waking — about a minute", running: "Awake", asleep: "Asleep", wake_failed: "Didn't wake", failed: "Not created", removing: "Being removed" },
    wakeFailed: "It didn't wake: {detail}",
    limitAll: "Spend limit reached ({period}: ${spent} of ${limit}). New runs wait until {resets}.",
    limitMember: "A member's spend limit is reached ({period}). Their new runs wait until {resets}.",
    periods: { daily: "today", weekly: "this week", monthly: "this month" },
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
  /** Cloud 3: creates a cloud host for this Mac's account (one click); answers its host id. */
  Rpc.make("CreateCloudHost", { payload: { name: Schema.String, size: Schema.optional(CloudSize) }, success: Schema.Struct({ machineId: Schema.String }), error: Schema.Union([CloudHostFailed, DbError]) }),
  /** The prepaid cloud balance (a team's, with `teamId`) and prices; null when not available. */
  Rpc.make("GetCloudBilling", { payload: { teamId: Schema.optional(Schema.String) }, success: Schema.NullOr(CloudBilling), error: DbError }),
  /** A payment page to add `cents` to the balance: the app opens its `url` in the browser. */
  Rpc.make("StartCloudTopUp", {
    payload: {
      cents: Schema.Number,
      teamId: Schema.optional(Schema.String),
      /** Also saves the card and turns automatic top-up on, with this monthly limit. */
      autoMonthCents: Schema.optional(Schema.Number),
    },
    success: Schema.Struct({ url: Schema.String }),
    error: Schema.Union([CloudHostFailed, DbError]),
  }),
  /** Automatic top-up's monthly limit; null turns it off and forgets the card. */
  Rpc.make("SetCloudAutoTopUp", { payload: { monthCents: Schema.NullOr(Schema.Number), teamId: Schema.optional(Schema.String) }, error: Schema.Union([CloudHostFailed, DbError]) }),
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

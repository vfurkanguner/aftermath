import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { DockLayout, LayoutTooLarge, LayoutVersionUnsupported, SaveLayoutEnvelope } from "./dock.js";
import { HtmlRenderGrant } from "./browser.js";
import { DbError, NotFound } from "./errors.js";
import { ThreadMoveRefused, ThreadMoveView } from "./thread-move.js";

/*
 * Remote access (remote-access spec, "Host identity and the LAN listener", "Signed connections",
 * "Pairing protocol"). Browser-safe: Schema and constants only. Every number and wire string of the
 * spec lives here, named. The LAN listener is plain HTTP/WS (owner: "Yerel ağda şifresiz bağlantı
 * olur."); what keeps a sniffer out is the Ed25519 signature on every request and upgrade.
 */

// ---------------------------------------------------------------- values (spec)

/** A signed request's `Aftermath-Ts` may differ from the host's clock by at most this much. */
export const REMOTE_TS_SKEW_MS = 30 * 1000;
/** A request nonce is remembered (and refused again) for this long. */
export const REMOTE_NONCE_TTL_MS = 60 * 1000;
/** LAN caps: unauthenticated requests (connections not yet authenticated) in flight at once. */
export const LAN_UNAUTH_IN_FLIGHT_MAX = 16;
/** LAN caps: a request's headers must arrive within this long. */
export const LAN_HEADER_TIMEOUT_MS = 5 * 1000;
/** LAN caps: sockets one paired device may hold open at once. */
export const LAN_SOCKETS_PER_DEVICE = 8;
/**
 * LAN caps: connections that have not yet carried an authenticated request. At this many, a new
 * connection evicts the oldest such one, so a peer without a key can never hold every slot.
 */
export const LAN_PREAUTH_CONNECTIONS_MAX = 16;
/** LAN caps: a whole request (headers and body) must arrive within this long. */
export const LAN_REQUEST_TIMEOUT_MS = 60 * 1000;
/** `/hello` costs one signature: at most this many answered per second, across all peers. */
export const HELLO_RATE_PER_SECOND = 20;
/**
 * A lost advert (its `dns-sd` ended while On: the daemon restarted, say) is registered again after
 * each of these delays in turn. The listener stays up throughout; after the last, the host stays On
 * but not discoverable (`advert-failed`).
 */
export const ADVERT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000] as const;
/** The longest Bonjour instance name (one DNS label), in UTF-8 bytes. */
export const BONJOUR_NAME_MAX_BYTES = 63;
/** A revoke, an ungrant or a sign-out reaches live sockets and the advert within this long. */
export const REMOTE_REVOKE_REACH_MS = 1000;
/** A host on the same LAN is discovered within this long. */
export const REMOTE_DISCOVERY_MS = 3 * 1000;
/**
 * macOS registers this Mac's own advert within this long. Usually about a second; when another host
 * on the network has the same name the daemon renames ours first, which took up to 6 s.
 */
export const REMOTE_ADVERT_WAIT_MS = 10 * 1000;
/** The pairing window (Task 5): open this long, one pending request, closed by 3 refusals. */
export const PAIRING_WINDOW_MS = 2 * 60 * 1000;
export const PAIRING_PENDING_MAX = 1;
export const PAIRING_REFUSALS_MAX = 3;
/** The `/pair` protocol version (`hello.v`). */
export const PAIR_PROTOCOL_VERSION = 1;
/** The comparison code: this many decimal digits (the digest mod 10^digits, zero-padded). */
export const PAIR_CODE_DIGITS = 6;
/** Pairing nonces (`hostNonce`, `clientNonce`): this many random bits, base64url on the wire. */
export const PAIR_NONCE_BITS = 256;
/** One `/pair` message, at most (an ID token is about 1–2 KB). */
export const PAIR_MESSAGE_MAX_BYTES = 16 * 1024;
/**
 * A `/pair` peer must send its `hello` and its `clientNonce` within this long (the account step may
 * take until the window closes): an idle peer cannot hold the one pending slot.
 */
export const PAIR_STEP_TIMEOUT_MS = 15 * 1000;
/**
 * From `hello` to the reveal (`clientNonce`), the account browser round included: a request that has
 * not shown its code by then is dropped, so a silent peer holds the one slot for this long at most.
 */
export const PAIR_REVEAL_TIMEOUT_MS = 60 * 1000;
/**
 * The ID tokens a host accepts: issued no longer ago than the pairing window lasts (they are made
 * for this pairing, minutes earlier at most).
 */
export const PAIR_ID_TOKEN_MAX_AGE_S = PAIRING_WINDOW_MS / 1000;
/** Names and emails a pairing carries, at most (characters). */
export const PAIR_NAME_MAX = 100;
export const PAIR_EMAIL_MAX = 254;
/** Ids a pairing carries (the client's account id, the host id, a device id), at most. */
export const PAIR_ID_MAX = 128;
/** A device id the host hands out: this many random bits, base64url (fits the verifier's id rule). */
export const DEVICE_ID_BITS = 128;
/** `hostId`: this many random bits, base32 (RFC 4648 alphabet, lower case, unpadded). */
export const HOST_ID_BITS = 128;
/** A request nonce: this many random bits (base64url on the wire). */
export const REMOTE_NONCE_BITS = 128;
/** The `/hello` challenge (`c`): 1..this many characters. */
export const HELLO_CHALLENGE_MAX = 256;
/** The production LAN bind (all interfaces); the port is chosen once and persisted. */
export const LAN_BIND_HOST = "0.0.0.0";

// ---------------------------------------------------------------- wire strings (spec, exact)

export const HOST_PROOF_CONTEXT = "aftermath-host-v1";
export const REQUEST_SIG_CONTEXT = "aftermath-req-v1";
export const PAIR_CONTEXT = "aftermath-pair-v1";
/** The fields of a signed payload are joined by this (the spec's `‖`). */
export const REMOTE_FIELD_SEPARATOR = "\n";
export const HEADER_DEVICE = "Aftermath-Device";
export const HEADER_TS = "Aftermath-Ts";
export const HEADER_NONCE = "Aftermath-Nonce";
export const HEADER_SIG = "Aftermath-Sig";
/** `GET /hello?c=<clientChallenge>` → `{ hostId, sig }`: the host proves its key first. */
export const HELLO_PATH = "/hello";
export const HELLO_CHALLENGE_PARAM = "c";
/** The pairing WebSocket (Task 5); unsigned, served only while the owner holds the window open. */
export const PAIR_PATH = "/pair";
// ---------------------------------------------------------------- iPhone (2026-12-07 spec)

/**
 * The contract's version for clients that tolerate skew (the iPhone app, spec §3): a phone works
 * with any host on the same `major`. `major` goes up on any change a phone built against the
 * previous one cannot survive (a removed or renamed RPC, a non-additive shape change, a changed
 * signing or pairing wire string); additive changes bump `minor`. Mac-to-Mac links keep their
 * exact-version rule.
 */
// 1.2: `GetNewChatOptions` (the phone's "New chat" and "New card"; a phone hides both below 1.2).
// 1.3: `PlaceThread` and `Thread.position` (the phone's hand-sorted threads).
export const CONTRACT_VERSION = { major: 1, minor: 3 } as const;
export const contractVersionText = (): string => `${CONTRACT_VERSION.major}.${CONTRACT_VERSION.minor}`;
/** A device's signing key: Ed25519 (Macs) or P-256 (the phone's Secure Enclave). */
export const DEVICE_KEY_ALGS = ["ed25519", "p256"] as const;
export const DeviceKeyAlg = Schema.Literals(DEVICE_KEY_ALGS);
export type DeviceKeyAlg = typeof DeviceKeyAlg.Type;
export const DEVICE_KINDS = ["mac", "phone"] as const;
export const DeviceKind = Schema.Literals(DEVICE_KINDS);
export type DeviceKind = typeof DeviceKind.Type;
/** The `/pair` protocol version a phone speaks (`hello.v`); Macs keep `PAIR_PROTOCOL_VERSION`. */
export const PAIR_PROTOCOL_VERSION_V2 = 2;
/** Pairing v2's comparison code input: the key algorithm and both push keys are bound. */
export const PAIR_CONTEXT_V2 = "aftermath-pair-v2";
/** The `qrMac` a QR-scanning phone sends: HMAC-SHA256 keyed with the QR token. */
export const PAIR_QR_CONTEXT = "aftermath-pair-v2-qr";
/** The push key's HKDF `info` prefix (`‖ hostId ‖ deviceId`). */
export const PUSH_KEY_CONTEXT = "aftermath-push-v1";
/** The phone window's QR token: this many random bits, base64url. */
export const PAIR_QR_TOKEN_BITS = 128;
/** A P-256 public key on the wire: the uncompressed X9.63 point (`04 ‖ X ‖ Y`), base64url. */
export const P256_POINT_BYTES = 65;
/** The pair link a phone scans: `aftermath://pair?v=2&h=&k=&n=&a=&t=`. */
export const PHONE_PAIR_URL_PREFIX = "aftermath://pair";

/** Bonjour: the service type and the TXT record, exactly `v=1` and `id=<hostId>`. */
export const BONJOUR_SERVICE_TYPE = "_aftermath._tcp";
export const BONJOUR_TXT_VERSION = "1";

// ---------------------------------------------------------------- copy

/** Plan-chosen copy (owner may reword). */
export const REMOTE_COPY = {
  offTitle: "Use this Mac from your other devices",
  offBody: "Follow threads, answer agents and start work from your phone or another Mac.",
  signInToTurnOn: "Sign in to turn on",
  finishSignIn: "Finish signing in in your browser",
  signInFailed: "Signing in did not finish. Try again.",
  turnOn: "Turn on",
  turningOn: "Turning on…",
  offNote: "Off now. Nothing can connect to this Mac",
  reachable: "{hostName} is reachable",
  reachableNote: "Only by the devices and people below",
  switchLabel: "Remote access",
  connection: "Connection",
  tailscale: "Tailscale",
  localNetwork: "Local network",
  encrypted: "Encrypted",
  notEncrypted: "Not encrypted",
  notUsed: "Off",
  noTailscale: "Not running on this Mac",
  advanced: "Advanced",
  advancedNote: "Address, port, access log",
  addressLabel: "Address",
  portLabel: "Port",
  noPortYet: "Chosen when first turned on",
  turnOnFailed: "Could not turn on remote access. Try again.",
  /** Remote final wave I1: the last sign-out's pairings have not all ended yet. */
  pairingsNotEnded: "Devices paired before you signed out could not be unpaired yet, so remote access stays off. Try again.",
  turnOffFailed: "Could not turn off remote access. Try again.",
  advertFailed: "Other Macs could not be told about this Mac on the network, so remote access is off. Try again.",
  advertRetrying: "Other Macs can't find this Mac on the network right now. Trying again…",
  advertLost: "Other Macs can't find this Mac on the network. Macs that connected before can still reach it.",
  identityReset: "This Mac's remote identity was reset. Pair your other Macs again.",
  dismiss: "Dismiss",
} as const;

/** Pairing copy: spec-exact strings first, then plan-chosen ones (owner may reword). */
export const PAIRING_COPY = {
  // spec, exact
  pairADevice: "Pair a device",
  confirmOn: "Confirm on {hostName}",
  codesDontMatch: "Codes don’t match",
  verifiedByAccount: "verified by Aftermath account",
  notVerified: "not verified",
  sameAs: "Same person as {name}",
  newAccount: "New account",
  approve: "Approve",
  deny: "Deny",
  connect: "Connect",
  signingIn: "Signing in in your browser…",
  cancel: "Cancel",
  // plan-chosen
  windowOpen: "Waiting for a Mac to pair · closes in {time}",
  windowHow: "On the other Mac, choose Add a device, then Another Mac",
  stopPairing: "Stop",
  promptTitle: "{deviceName} wants to connect",
  promptCode: "Check that both screens show this code",
  promptMismatch: "Pairing stopped. The codes did not match.",
  promptFailed: "That did not go through. Try again.",
  promptOwner: "This is your own account, so it can use every project.",
  promptProjects: "Projects they can use",
  promptNoProjects: "No projects yet",
  otherMacsTitle: "Macs you can open",
  discoveredEmpty: "No Macs found yet",
  addressLabel: "Or type its address",
  addressPlaceholder: "192.168.1.20:52345",
  addressInvalid: "Type an address as host:port",
  connecting: "Connecting…",
  refused: {
    denied: "The other Mac said no",
    mismatch: "Pairing cancelled: the codes didn't match",
    timeout: "The pairing window on the other Mac closed",
    busy: "The other Mac is pairing with another device. Try again in a moment",
    closed: "{hostName} isn't waiting for a pairing. Click “Pair a device” there first",
    "identity-changed": "{hostName}'s identity changed — forget it, then pair again",
    version: "{hostName} runs a version of Aftermath that can't pair with this one. Update both Macs, then try again",
  },
  /** `failed` phases (2026-12-11): the pairing never reached the other Mac's owner. */
  failed: {
    unreachable: "Couldn't reach {hostName}",
    "not-signed-in": "Sign in to pair this Mac",
    incompatible: "{hostName} runs a version of Aftermath that can't pair with this one. Update both Macs, then try again",
    unexpected: "Pairing failed unexpectedly{detail}. Try again",
    self: "That's this Mac. Pick the other Mac in the list",
  },
  /** What the OS said when the connection could not open. */
  connectErrors: {
    "no-route": "macOS said “No route to host”: it did not let Aftermath reach that address.",
    refused: "Nothing answered on that port (connection refused). Is remote access on there?",
    timeout: "The other Mac didn't answer in time.",
    "not-found": "That address couldn't be found.",
    other: "The connection failed{detail}.",
  },
  unreachableHelp:
    "Check that Aftermath is allowed under Local Network on both Macs (System Settings › Privacy & Security › Local Network), that the other Mac's firewall lets Aftermath in, and that both Macs are on the same network with Wi-Fi client isolation off (guest networks often block Macs from reaching each other). Or type the other Mac's Tailscale address.",
  openLocalNetwork: "Open Local Network settings",
  localNetworkTitle: "Local Network",
  localNetwork: {
    unknown: "Couldn't tell yet: no other Mac on this network answered.",
    allowed: "Aftermath can reach other Macs on this network.",
    denied:
      "macOS or this network is blocking Aftermath from reaching Macs here. Check that Aftermath is on under System Settings › Privacy & Security › Local Network, then quit and reopen Aftermath; if it is already on, turn it off and on again (after an update macOS may treat Aftermath as a new app). If that is not it, this network may keep devices apart (guest Wi-Fi often does), or the other Mac's firewall drops the connection.",
  },
  notSignedIn: "Sign in to pair this Mac",
  noKeychain: "This Mac can't keep a pairing key right now",
  connectingDevice: "A device is trying to pair…",
  previouslyRevoked: "This account's access was revoked before",
  review: "Review",
  codesMatch: "Codes match",
  waitingForHost: "Approve on {hostName} to finish",
  waitingForDevice: "Waiting for {deviceName} to confirm the code",
  accountChoice: "Account",
  alreadyGranted: "already granted",
  linkUnverified: "Not verified: “{name}” is the name the other Mac gave, not one an Aftermath account confirmed",
  // iPhone spec §5.1 (plan-chosen)
  phoneTitle: "Pair an iPhone",
  phoneWaiting: "Waiting for your iPhone · closes in {time}",
  yourPhone: "Your iPhone (scanned the code)",
} as const;
/**
 * UI 14 (plan-chosen, owner may reword): the one "Add a device" flow — choose Phone · Another Mac ·
 * Server or cloud, then one screen per step with its progress — and the host's matching steps.
 */
export const ADD_DEVICE_COPY = {
  button: "Add a device",
  title: "Add a device",
  add: "Add {what}",
  chooseNote: "Choose what to add",
  cancel: "Cancel",
  back: "Back",
  done: "Done",
  close: "Close",
  tryAgain: "Try again",
  choices: {
    phone: { label: "iPhone", inTitle: "an iPhone", note: "See and steer your threads from anywhere" },
    mac: { label: "Another Mac", inTitle: "another Mac", note: "On this network or your Tailscale" },
    server: { label: "Server or cloud", inTitle: "a server", note: "Runs agents while your Mac sleeps" },
    cloud: { label: "Cloud host", inTitle: "a cloud host", note: "A computer we run for you. It keeps working while your Mac sleeps." },
  },
  steps: {
    phone: { scan: "Scan the code", confirm: "Confirm the code", done: "Done" },
    mac: { find: "Pick the Mac", confirm: "Confirm the code", done: "Done" },
    server: { link: "Paste the link", connect: "Connect", done: "Done" },
  },
  phone: {
    title: "Add your iPhone",
    steps: ["Open Aftermath on your iPhone", "Tap **Scan a code**", "Point it at this screen"],
    waiting: "Waiting for your iPhone",
    starting: "Making a code…",
    offTitle: "Turn on remote access first",
    needsRemote: "Phones reach this Mac through remote access. Turn it on to pair a phone.",
    turnOn: "Turn on remote access",
    signInFirst: "Sign in on this Mac first. Your iPhone then pairs with you.",
    signIn: "Sign in",
    showCode: "Show the code",
    busyTitle: "Another device is pairing",
    connecting: "Your iPhone is connecting…",
    confirmTitle: "Check the code",
    confirmBody: "Approve on this Mac when your iPhone shows the same code.",
    review: "Review the request",
    doneTitle: "Your iPhone is connected",
    doneBody: "You can now follow threads and answer agents on it.",
    notPaired: "The iPhone wasn't paired. Open the pairing again to retry.",
    expired: "The code expired before an iPhone scanned it.",
    busy: "Review its request, or stop it to add your iPhone.",
    stop: "Stop that pairing",
    closesIn: "Code valid for {time}",
  },
  mac: {
    title: "Add another Mac",
    body: "On the other Mac, turn on Remote access and choose Pair a device.",
    onNetwork: "On this network",
    pairedAlready: "Already paired",
    doneTitle: "{hostName} is connected",
    doneBody: "You can now run threads and cards on it.",
    startThread: "Start a thread on {hostName}",
  },
  server: {
    title: "Add your own server",
    body: "Start Aftermath on the server. It prints a link; paste it here.",
    add: "Add server",
    orCloud: "Use Aftermath Cloud",
    connecting: "Connecting to the server…",
    doneTitle: "Server added",
    doneBody: "It shows under Machines.",
  },
  /** The staged check after a Mac could not be reached: each check, and what fixes it. */
  checks: {
    title: "What to check",
    localNetwork: {
      label: "Local Network permission",
      denied: "macOS or this network blocks Aftermath from reaching Macs here.",
      allowed: "Aftermath may reach Macs on this network.",
      unknown: "Make sure Aftermath is allowed under Local Network on both Macs.",
    },
    remoteOn: { label: "Remote access on the other Mac", fix: "On the other Mac, turn on Settings › Remote access, then click “Pair a device”." },
    firewall: { label: "Firewall", fix: "On the other Mac, let Aftermath through the firewall (System Settings › Network › Firewall › Options)." },
    wifi: { label: "Same network", fix: "Put both Macs on the same network with Wi-Fi client isolation off (guest networks often block devices from reaching each other)." },
    tailscale: { label: "Tailscale address", fix: "On another network, type the other Mac's Tailscale address (shown there under Remote access › Advanced) instead." },
    typeAddress: "Type an address",
  },
  /** The other Mac is on but not waiting for a pairing (it used to say a generic "not accepting pairings"). */
  closedTitle: "{hostName} isn't waiting for a pairing",
  closedFix: "On {hostName}, open Settings › Remote access and click “Pair a device”, then try again here. The window stays open for a few minutes.",
  // The host's side ("Pair a device" window and its prompt).
  remove: "Remove",
  route: { lan: "LAN", tailnet: "Tailscale", direct: "Direct", relay: "Relayed" },
} as const;

export const pairingCopy = (template: string, values: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (all, key: string) => values[key] ?? all);

/**
 * The advert's trouble, cleared by the next successful registration or by Off:
 * - `advert-retrying`: On, the advert was lost and is being registered again;
 * - `advert-failed`: Off, because On could not register it; or On after every retry failed (the
 *   listener stays up: Macs that know the address still connect, new ones cannot discover it).
 */
/*
 * Tailscale (2026-12-06 spec, "Remote access over Tailscale"):
 * - `tailnet-missing`: "Reachable on" is `tailscale-only` and this Mac has no tailnet address, so
 *   remote access is On but not listening; it binds as soon as one appears;
 * - `tailnet-check-failed`: the same-user check could not ask Tailscale (`whois`), so tailnet
 *   connections are refused (fail closed); cleared by the next successful lookup.
 */
export const REMOTE_PROBLEMS = ["advert-retrying", "advert-failed", "tailnet-missing", "tailnet-check-failed"] as const;
export const RemoteProblem = Schema.Literals(REMOTE_PROBLEMS);
export type RemoteProblem = typeof RemoteProblem.Type;

/**
 * A notice the owner must see, kept (across relaunches) until dismissed: `identity-reset`, the host
 * key no longer opened with the Keychain data key, so a new identity was made and every pairing ended.
 */
export const REMOTE_NOTICES = ["identity-reset"] as const;
export const RemoteNotice = Schema.Literals(REMOTE_NOTICES);
export type RemoteNotice = typeof RemoteNotice.Type;

// ---------------------------------------------------------------- Tailscale (2026-12-06 spec)

/**
 * Advanced → "Reachable on": `lan-and-tailscale` (default; binds `0.0.0.0`), `tailscale-only`
 * (binds the tailnet IPv4 only, no Bonjour advert; the headless VPS always), `lan-only` (tailnet
 * connections are refused at accept).
 */
export const REMOTE_REACHES = ["lan-and-tailscale", "tailscale-only", "lan-only"] as const;
export const RemoteReach = Schema.Literals(REMOTE_REACHES);
export type RemoteReach = typeof RemoteReach.Type;
export const REMOTE_REACH_DEFAULT: RemoteReach = "lan-and-tailscale";
/** The tailnet interfaces are scanned again this often while remote access is on. */
export const TAILNET_POLL_MS = 10 * 1000;
/** One `tailscale` CLI call (`status`, `whois`) gets this long. */
export const TAILSCALE_CLI_TIMEOUT_MS = 3 * 1000;
/** A `whois` answer (and `status`'s own user) is reused this long per peer address. */
export const TAILSCALE_WHOIS_TTL_MS = 60 * 1000;

/**
 * How a route reaches its host: the LAN (plain), the tailnet (WireGuard, by the network), or `direct`
 * (Cloud 2: a cloud host's or own server's public wss endpoint; the TLS is transport only, Noise IK
 * with the host's pinned static runs inside, as on the other two).
 */
/*
 * Remote access without Tailscale (AFT-546): `relay`, the host Mac's relay object on the auth Worker
 * (a WebSocket both ends open), which forwards only the Noise IK bytes, shown as "Relayed". LAN and
 * the tailnet are tried first when they answer.
 */
export const ROUTE_KINDS = ["lan", "tailnet", "direct", "relay"] as const;
export const RouteKind = Schema.Literals(ROUTE_KINDS);
export type RouteKind = typeof RouteKind.Type;

/** A route the host hands its paired devices (`GetHostRoutes`): a tailnet literal or MagicDNS name. */
export const HostRoute = Schema.Struct({ kind: RouteKind, address: Schema.String, port: Schema.Number });
export type HostRoute = typeof HostRoute.Type;

/**
 * `GetHostInfo` (iPhone spec §3, §8): the host's contract version (`"<major>.<minor>"`) and name,
 * asked over the signed channel so the phone re-checks what `/hello` hinted.
 */
export const HostInfo = Schema.Struct({ contract: Schema.String, hostName: Schema.String });
export type HostInfo = typeof HostInfo.Type;

/** Spec-exact chip, then plan-chosen copy (owner may reword). */
export const TAILNET_COPY = {
  // spec, exact
  chip: "Tailscale · encrypted by WireGuard",
  viaTailnet: "via tailnet",
  // plan-chosen
  reachLabel: "Reachable on",
  reaches: {
    "lan-and-tailscale": "LAN and Tailscale",
    "tailscale-only": "Tailscale only",
    "lan-only": "LAN only",
  },
  reachFixed: "This server is always reachable on Tailscale only",
  sameUserLabel: "Only my Tailscale devices",
  sameUserNote: "Refuse devices of other Tailscale users on a shared tailnet. Paired devices still need their key.",
  tailnetMissing: "Tailscale isn't running on this Mac. Waiting for it…",
  tailnetCheckFailed:
    "Tailscale couldn't confirm who is connecting, so Tailscale connections are refused. Turn off “Only my Tailscale devices” under Advanced to allow them.",
  reachFailed: "Could not change where this Mac is reachable. Try again.",
} as const;

// ---------------------------------------------------------------- schemas

export const PAIRED_AS = ["owner", "person"] as const;
export const PairedAs = Schema.Literals(PAIRED_AS);
export type PairedAs = typeof PairedAs.Type;

/**
 * A pairing request waiting for the host owner: the account (the Worker account's name and email
 * when verified, else as the client states them), whether its account verified it, the class (`owner` only
 * when a verified, nonce-bound `sub` equals the host owner's), the existing account it matched by
 * verified `sub`, the device and the comparison code.
 */
/**
 * An existing person account the owner can link a request to ("Same person as {name}"), or the
 * account a verified `sub` matched, with its project grants now (shown ticked: a pairing only adds).
 */
export const PairingAccount = Schema.Struct({
  accountId: Schema.String,
  name: Schema.String,
  email: Schema.NullOr(Schema.String),
  /** Its Aftermath account (the auth Worker) verified it when it was paired. */
  verified: Schema.Boolean,
  grants: Schema.Array(Schema.String),
});
export type PairingAccount = typeof PairingAccount.Type;

export const PairingRequest = Schema.Struct({
  requestId: Schema.String,
  account: Schema.Struct({ name: Schema.String, email: Schema.NullOr(Schema.String) }),
  /** `qr`: a phone that scanned this window's QR code (iPhone spec §5.2): the owner's device. */
  verification: Schema.Literals(["account", "none", "qr"]),
  kind: PairedAs,
  /** A phone (pairing v2); absent for a Mac. */
  deviceKind: Schema.optionalKey(DeviceKind),
  matchedAccountId: Schema.NullOr(Schema.String),
  /** A revoked account holds this verified `sub`: an approval makes a new account (a revoked one stays revoked). */
  previouslyRevoked: Schema.Boolean,
  deviceName: Schema.String,
  code: Schema.String,
  /** The client's user said "Codes match": only then can the owner approve. */
  clientConfirmed: Schema.Boolean,
  /**
   * A person only: the matched account alone (`matchedAccountId` set), else every live person
   * account, for "Same person as {name}" beside "New account". Empty for the owner's own Mac.
   */
  accounts: Schema.Array(PairingAccount),
});
export type PairingRequest = typeof PairingRequest.Type;

/** A host the client's discovery sees now (`dns-sd`, query-only). */
export const DiscoveredHost = Schema.Struct({
  hostId: Schema.String,
  name: Schema.String,
  /** IPv4 addresses to dial, best first. */
  addresses: Schema.Array(Schema.String),
  port: Schema.Number,
  /** This Mac already holds a pairing with it. */
  paired: Schema.Boolean,
  /**
   * Set when another listed Mac has the same name: what tells them apart (the host name it
   * advertises under, else its address).
   */
  hint: Schema.optionalKey(Schema.String),
});
export type DiscoveredHost = typeof DiscoveredHost.Type;

/**
 * `identity-changed` is the client's own refusal: the host answered with a key other than the one
 * this Mac pinned for that host id (Forget it first, then pair again). `version`: the host does not
 * speak the hello's protocol version (a client shows it as the `incompatible` failure).
 */
export const PAIRING_REFUSALS = ["denied", "mismatch", "timeout", "busy", "closed", "identity-changed", "version"] as const;
export const PairingRefusal = Schema.Literals(PAIRING_REFUSALS);
export type PairingRefusal = typeof PairingRefusal.Type;

/**
 * Why a pairing ended before the other Mac's owner could answer (2026-12-11): it could not be
 * reached (`error` says what the OS said), this Mac is not signed in, the other Mac speaks another
 * protocol, the address is this Mac itself, or something unexpected (`detail`).
 */
export const PAIRING_FAILURES = ["unreachable", "not-signed-in", "incompatible", "unexpected", "self"] as const;
export const PairingFailure = Schema.Literals(PAIRING_FAILURES);
export type PairingFailure = typeof PairingFailure.Type;
/** The OS's reason a connection did not open: EHOSTUNREACH/ENETUNREACH, ECONNREFUSED, a timeout, an unknown name. */
export const CONNECT_ERRORS = ["no-route", "refused", "timeout", "not-found", "other"] as const;
export const ConnectError = Schema.Literals(CONNECT_ERRORS);
export type ConnectError = typeof ConnectError.Type;

/**
 * Whether macOS lets this app reach Macs on the LAN (Local Network privacy): `denied` when a Mac
 * that answers on mDNS gives "No route to host" and no LAN Mac could be reached; `unknown` until a
 * LAN Mac was probed.
 */
export const LOCAL_NETWORK_STATES = ["unknown", "allowed", "denied"] as const;
export const LocalNetworkState = Schema.Literals(LOCAL_NETWORK_STATES);
export type LocalNetworkState = typeof LocalNetworkState.Type;
/** System Settings › Privacy & Security › Local Network. */
export const LOCAL_NETWORK_SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork";

/** System Settings › Privacy & Security, at what dictation was refused. */
export const PRIVACY_SETTINGS_URLS = {
  microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  speech: "x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition",
} as const;

/**
 * The client's pairing, step by step. `browser`: the fresh account ID token round is waiting in the
 * system browser (the renderer opens `url`, an `/auth/begin` URL of this Mac's own server).
 */
export const PairingPhase = Schema.Union([
  Schema.Struct({ phase: Schema.Literal("connecting") }),
  Schema.Struct({ phase: Schema.Literal("browser"), url: Schema.String }),
  /** `pairingId`: this pairing's handle for `ConfirmCode` / `RejectCode` (another pairing cannot answer for it). */
  Schema.Struct({ phase: Schema.Literal("code"), pairingId: Schema.String, code: Schema.String, hostName: Schema.String }),
  /** The user said "Codes match"; the host owner's Approve is awaited (nothing is stored before it). */
  Schema.Struct({ phase: Schema.Literal("confirmed"), pairingId: Schema.String, code: Schema.String, hostName: Schema.String }),
  Schema.Struct({ phase: Schema.Literal("paired"), hostId: Schema.String }),
  /** `hostName`: for `identity-changed`, the name this Mac pinned that host under (the Mac the user knows). */
  Schema.Struct({ phase: Schema.Literal("refused"), reason: PairingRefusal, hostName: Schema.optionalKey(Schema.String) }),
  /** The pairing ended on this side (see `PairingFailure`); `error` for `unreachable`, `detail` for `unexpected` / `other`. */
  Schema.Struct({
    phase: Schema.Literal("failed"),
    reason: PairingFailure,
    error: Schema.optionalKey(ConnectError),
    detail: Schema.optionalKey(Schema.String),
  }),
]);
export type PairingPhase = typeof PairingPhase.Type;

export const PairedHost = Schema.Struct({ hostId: Schema.String, name: Schema.String, pairedAs: PairedAs });
export type PairedHost = typeof PairedHost.Type;

export const RemoteConnected = Schema.Struct({
  accountId: Schema.String,
  name: Schema.String,
  deviceName: Schema.String,
  /** The host owner's own Mac (the chip names it "you"). */
  owner: Schema.Boolean,
});
export type RemoteConnected = typeof RemoteConnected.Type;

/**
 * The host side of remote access, for its owner's Settings. `hostId`, `hostPub` and `port` exist
 * once the identity was made (the first On) and stay while Off; `hostPub` is the host's Ed25519
 * public key (raw 32 bytes, base64url), the key `/hello` proofs verify against.
 */
export const RemoteHostState = Schema.Struct({
  on: Schema.Boolean,
  hostId: Schema.NullOr(Schema.String),
  hostPub: Schema.NullOr(Schema.String),
  port: Schema.NullOr(Schema.Number),
  hostName: Schema.String,
  /** Advanced → "Reachable on" (Tailscale spec). */
  reach: RemoteReach,
  /** The headless VPS: `reach` is fixed to `tailscale-only` and the setting is shown locked. */
  reachFixed: Schema.Boolean,
  /** Advanced → "Only my Tailscale devices": the silent `whois` same-user check (on by default). */
  sameUserCheck: Schema.Boolean,
  /** This Mac's tailnet as detected now; null when no Tailscale address is up. */
  tailnet: Schema.NullOr(Schema.Struct({ addresses: Schema.Array(Schema.String), dnsName: Schema.NullOr(Schema.String) })),
  pairing: Schema.NullOr(
    Schema.Struct({
      closesAt: Schema.Number,
      /** A device holds the one slot but has not shown its code yet ("A device is trying to pair…"). */
      connecting: Schema.Boolean,
      pending: Schema.NullOr(PairingRequest),
      /** "Pair a phone": the link the QR code shows (it carries this window's one-time token). */
      phoneUrl: Schema.optionalKey(Schema.String),
    }),
  ),
  connected: Schema.Array(RemoteConnected),
  problem: Schema.NullOr(RemoteProblem),
  notice: Schema.NullOr(RemoteNotice),
});
export type RemoteHostState = typeof RemoteHostState.Type;

/** Remote access needs this Mac's owner signed in. */
export class NotSignedIn extends Schema.TaggedError<NotSignedIn>()("NotSignedIn", {}) {}

/**
 * Remote access could not start: no Keychain data key to seal the host key with (the standalone
 * server), the LAN port could not be bound or served, or the advert could not be registered.
 * `pairings-not-ended` (remote final wave I1): the pairings of the last sign-out have not all ended
 * yet (the end failed and is retried); no device paired before it may reconnect.
 */
/** `reach-fixed` (Tailscale spec): the headless VPS is always `tailscale-only`. */
export const REMOTE_UNAVAILABLE_REASONS = ["no-keychain", "listen-failed", "advert-failed", "pairings-not-ended", "reach-fixed"] as const;
export class RemoteUnavailable extends Schema.TaggedError<RemoteUnavailable>()("RemoteUnavailable", {
  reason: Schema.Literals(REMOTE_UNAVAILABLE_REASONS),
}) {}

/** The owner's Approve came before the other Mac's "Codes match": nothing was stored; approve again once it confirms. */
export class PairingNotConfirmed extends Schema.TaggedError<PairingNotConfirmed>()("PairingNotConfirmed", {}) {}

/** The pairing window can open only while remote access is on. */
export class RemoteOff extends Schema.TaggedError<RemoteOff>()("RemoteOff", {}) {}

// ---------------------------------------------------------------- the client link (Task 7)

/**
 * Close codes a host gives a remote socket when access ends (the client's link maps each to a
 * state): the device or account was revoked, the host signed out, its identity was reset, or the
 * client unpaired itself.
 */
export const REMOTE_CLOSE = { revoked: 4001, hostSignedOut: 4002, identityReset: 4003, unpaired: 4004 } as const;
/** The proxy's own close codes toward the renderer: the link is not online, or the host refused the upgrade. */
export const REMOTE_PROXY_CLOSE = { linkDown: 4010, hostRefused: 4011 } as const;

/**
 * The client's link to one paired host. `connecting` (first dial), `online`, `reconnecting` (the
 * link dropped; dialing again with backoff), and the states that need the user: `removed` (this
 * Mac's pairing was revoked), `host-signed-out`, `identity-changed` (the host proved another key
 * than the pin), `version-mismatch` (`GetAppInfo` differs), `clock-skew` (more than
 * `REMOTE_TS_SKEW_MS` apart).
 */
export const REMOTE_LINK_STATES = [
  "connecting",
  "online",
  "reconnecting",
  "removed",
  "host-signed-out",
  "identity-changed",
  "version-mismatch",
  "clock-skew",
] as const;
export const RemoteLinkState = Schema.Literals(REMOTE_LINK_STATES);
export type RemoteLinkState = typeof RemoteLinkState.Type;
/** The states the link stays in until the user acts (no redial). */
export const REMOTE_LINK_FINAL_STATES: ReadonlySet<RemoteLinkState> = new Set(["removed", "host-signed-out", "identity-changed", "version-mismatch"]);

/**
 * A non-final hint beside `connecting`/`reconnecting` (Task 8 fix round 1, M4): after
 * `LINK_RESET_HINT_AFTER_DIALS` failed dials in a row the host may have reset its identity and moved
 * address, which this Mac cannot tell from a host that is off; the window suggests Forget.
 */
export const RemoteLinkHint = Schema.Literal("maybe-reset");
export type RemoteLinkHint = typeof RemoteLinkHint.Type;
/** `via`: the kind of route the online control socket runs over (Tailscale spec; the window's chip). */
export const RemoteLink = Schema.Struct({
  hostId: Schema.String,
  hostName: Schema.String,
  state: RemoteLinkState,
  hint: Schema.optionalKey(RemoteLinkHint),
  via: Schema.optionalKey(RouteKind),
});
export type RemoteLink = typeof RemoteLink.Type;

/** Dial again after each of these in turn (then the last, steadily) while the link is down. */
export const RECONNECT_BACKOFF_MS = [250, 500, 1000, 2000, 5000] as const;
/** Each backoff step is spread by up to this fraction either way, so clients that lost the same host do not redial in lockstep. */
export const RECONNECT_JITTER = 0.2;
/** Failed dials in a row before the window suggests the host may have been reset (`RemoteLinkHint`). */
export const LINK_RESET_HINT_AFTER_DIALS = 6;
/** The last good addresses a link keeps (`paired_hosts.last_addresses`), newest first. */
export const LINK_LAST_ADDRESSES_MAX = 4;
/** The link pings its host this often on the control socket (Task 8). */
export const LINK_PING_MS = 5 * 1000;
/**
 * With nothing from the host (no pong, no frame) for this long the link is dead and redials
 * (`reconnecting`): a host that froze or vanished without a FIN. Its proxied sockets end with it.
 */
export const LINK_DEAD_AFTER_MS = 15 * 1000;
/**
 * A control dial waits at most this long for Bonjour's answer before it tries the last good
 * addresses; a later answer is used by the next dial (a host that is not advertising never slows a
 * redial by the whole discovery timeout).
 */
export const LINK_BONJOUR_WAIT_MS = 1000;
/** One dial (TCP connect, the host proof, the signed upgrade) gives up after this long. */
export const REMOTE_DIAL_TIMEOUT_MS = 5 * 1000;
/** A proxied socket waits at most this long for its host's link to come online. */
export const REMOTE_PROXY_WAIT_MS = 10 * 1000;
/**
 * A window's own RPC WebSocket waits only this long before it is refused. A browser opens one WebSocket per
 * address at a time, so an upgrade held here also holds the window's own socket to this Mac, which
 * says why the link is down (and "Try now"). It must stay well under the client's open timeout (3 s).
 */
export const REMOTE_PROXY_SOCKET_WAIT_MS = 1000;
/** A link nobody uses (no window, no proxied socket) closes after this long. */
export const REMOTE_LINK_LINGER_MS = 5 * 1000;
/** Pooled HTTP connections a link keeps to its host (cap URLs); the device cap is `LAN_SOCKETS_PER_DEVICE`. */
export const REMOTE_HTTP_SOCKETS_MAX = 3;
/**
 * Task 12: proxied device streams a client keeps open to one host at a time (each is a host socket,
 * out of the host's `LAN_SOCKETS_PER_DEVICE`): with the control socket, the window's RPC socket and
 * `REMOTE_HTTP_SOCKETS_MAX` pooled cap requests, the device's eight are never exceeded. One more is
 * refused (`503`) before any upgrade.
 */
export const REMOTE_PROXY_DEVICE_SOCKETS_MAX = 3;
/**
 * Task 12: a host's kept HTML test report, viewed from its window, is copied to this Mac
 * (`<dataDir>/REMOTE_TEST_REPORT_COPY_DIR/<hostId>`) and opened in the system browser from this
 * Mac's own `/test-report` route (the same sandboxed, opaque-origin page a local report gets), never
 * on this Mac's origin unsandboxed and never with the window's token in the URL. A copy's capability
 * is served to this Mac's own window and to the owner's other Macs (owner devices, by design), never
 * to another account. A host's copies go when it is forgotten. A copy is at most
 * `REMOTE_TEST_REPORT_COPY_MAX_BYTES`; the newest `REMOTE_TEST_REPORT_COPIES_MAX` are kept.
 */
export const REMOTE_TEST_REPORT_COPY_DIR = "remote-test-reports";
export const REMOTE_TEST_REPORT_COPY_MAX_BYTES = 64 * 1024 * 1024;
export const REMOTE_TEST_REPORT_COPIES_MAX = 16;
/**
 * Task 12 fix round 1: one copy's whole fetch (link, headers and body) ends after this long; a
 * failed, slow or oversize copy leaves no file. One copy per host at a time.
 */
export const REMOTE_TEST_REPORT_COPY_TIMEOUT_MS = 60 * 1000;

/** The client's proxy: `/remote/<hostId>/{rpc,files,device,test-report}` on its own loopback server. */
export const REMOTE_PROXY_PREFIX = "/remote";
/** A host id as the client sees it in a path (base32, lower case; bounded). */
export const REMOTE_HOST_ID_PATTERN = /^[a-z2-7]{1,64}$/;
export const remoteBasePath = (hostId: string): string => `${REMOTE_PROXY_PREFIX}/${hostId}`;
/** The client's own layout row for a host's window (the layout lives on the client, keyed by host id). */
export const REMOTE_LAYOUT_PREFIX = "remote:";
/**
 * A host's window holds a token of its own, scoped to that host (fix round 1, I4): it reaches only
 * `/remote/<hostId>/{rpc,files,device,test-report}` and `/remote/<hostId>/local` (`RemoteWindowRpcs`:
 * the window's own link state and layout), never this Mac's `/rpc` or another host. Main mints it at
 * `/remote/<hostId>/window-token` with the full token, and releases it when the window closes.
 */
export const REMOTE_WINDOW_RPC_PATH = "/local";
export const REMOTE_WINDOW_TOKEN_PATH = "/window-token";
/** The window-token query parameter a release names (`DELETE …/window-token?t=`). */
export const REMOTE_WINDOW_TOKEN_PARAM = "t";
/** A window token: this many random bytes, base64url. */
export const REMOTE_WINDOW_TOKEN_BYTES = 32;
/** The largest frame a host may send through the proxy (the `ws` default the local RPC server uses). */
export const REMOTE_WS_MAX_PAYLOAD_BYTES = 100 * 1024 * 1024;
/**
 * A host's answer to a signed request from a device it no longer pairs with (the signature checks
 * against that device's ended key): `401` with `Aftermath-Refusal: unpaired`. Only the key holder can
 * draw it; every other refusal stays a bare 401, which the client treats as transient.
 */
export const HEADER_REFUSAL = "Aftermath-Refusal";
export const REFUSAL_UNPAIRED = "unpaired";

/** Spec-exact copy, then plan-chosen copy (owner may reword). */
export const LINK_COPY = {
  windowTitle: "Aftermath — {hostName}",
  chip: "LAN · not encrypted",
  /** Cloud 2: a direct route (plan-chosen). */
  directChip: "Direct · encrypted by Noise",
  /** AFT-546: the relay room forwards only ciphertext (plan-chosen). */
  relayChip: "Relayed · encrypted by Noise",
  reconnecting: "Reconnecting to {hostName}",
  reconnectingNote: "Agents keep working there. You can send again when it is back.",
  tryNow: "Try now",
  versionMismatch: "Update Aftermath on both Macs",
  versionMismatchNote: "This Mac and {hostName} run different versions, so they can't work together yet.",
  // plan-chosen
  connecting: "Connecting to {hostName}",
  hostSignedOut: "{hostName} signed out",
  hostSignedOutNote: "Once its owner is signed in there again, pair this Mac once more. Your own projects are not affected.",
  identityChanged: "{hostName} was reset",
  identityChangedNote: "It no longer knows this Mac. Forget it, then pair again. Your own projects are not affected.",
  clockSkew: "The clocks don't match",
  clockSkewNote: "This Mac and {hostName} are more than 30 seconds apart. Set both to the automatic time.",
  removed: "You no longer have access to {hostName}",
  removedNote: "Its owner removed this Mac. Your own projects are not affected.",
  askForAccess: "Ask for access",
  pairAgain: "Pair again",
  goToMine: "Go to my projects",
  maybeReset: "If {hostName} was reset, forget it and pair again",
  forget: "Forget",
  forgetConfirm: "Forget {hostName} on this Mac? You will need to pair again.",
  forgetCancel: "Cancel",
} as const;

// ---------------------------------------------------------------- accounts, revocation, audit (Task 10)

/** A client's signed `POST /unpair` (its sign-out): the host ends that device (`signed-out`). */
export const UNPAIR_PATH = "/unpair";
/**
 * Noise spec: a client's signed `POST /noise-key` (body `{ pub, sig }`, its X25519 static bound to its
 * device key) answered `{ pub, sig }` (the host's, bound to the host key). The one signed request
 * the host takes in plaintext from a Mac: it bootstraps the encrypted transport.
 */
export const NOISE_KEY_PATH = "/noise-key";
/** A `/noise-key` body is two short base64url strings; anything bigger is refused. */
export const NOISE_KEY_BODY_MAX = 1024;
/** A signing-out client waits at most this long for each host's `/unpair` answer, then deletes its pins anyway. */
export const UNPAIR_TIMEOUT_MS = 2 * 1000;
/**
 * A device whose last socket closed counts as connected for this long more: a link redialing, or a
 * window replacing its socket, is not a new connection (no second "connected" notification).
 */
export const REMOTE_PRESENCE_GRACE_MS = 3 * 1000;
/**
 * Retention: `remote_audit` and `remote_activity` each keep their newest this many rows (pruned on
 * every write and at boot). A count, not an age: pairings never expire, so how a long-lived pairing
 * began must stay readable however old it is.
 */
export const REMOTE_AUDIT_ROWS_MAX = 5000;
/**
 * Presence rows (`connect`, `disconnect`) in `remote_audit` keep their own newest this many (fix
 * round 1, I3): a device reconnecting all day prunes only presence rows, never a pairing, a grant or
 * a revocation (those keep `REMOTE_AUDIT_ROWS_MAX`).
 */
export const REMOTE_AUDIT_PRESENCE_ROWS_MAX = 2000;
/** `ListRemoteAudit` returns at most this many entries. */
export const REMOTE_AUDIT_LIST_MAX = 500;

export const RemoteAccountDevice = Schema.Struct({
  deviceId: Schema.String,
  name: Schema.String,
  pairedAt: Schema.String,
  lastSeenAt: Schema.NullOr(Schema.String),
  /** The address of its current connection; null while offline. */
  address: Schema.NullOr(Schema.String),
  online: Schema.Boolean,
  /** UI 14: a Mac or a phone (its row's icon); absent from an older host. */
  kind: Schema.optionalKey(DeviceKind),
  /** How its current connection arrived (on a tailnet address of this Mac, or not); null while offline. */
  via: Schema.NullOr(RouteKind),
  /** A phone registered for this Mac's notifications; absent from an older host. */
  notifies: Schema.optionalKey(Schema.Boolean),
});
export type RemoteAccountDevice = typeof RemoteAccountDevice.Type;

export const RemoteAccountView = Schema.Struct({
  accountId: Schema.String,
  kind: Schema.Literals(["owner", "person"]),
  name: Schema.String,
  email: Schema.String,
  verified: Schema.Boolean,
  /** A person's granted project ids (sorted); the owner's own Macs see everything (empty here). */
  grants: Schema.Array(Schema.String),
  devices: Schema.Array(RemoteAccountDevice),
});
export type RemoteAccountView = typeof RemoteAccountView.Type;

/** `activity`: a `remote_activity` line (an attributed action without a card line, Task 11). */
export const REMOTE_AUDIT_KINDS = [
  "pair",
  "deny",
  "grant",
  "ungrant",
  "connect",
  "disconnect",
  "revoke",
  "signed-out",
  "reset",
  "activity",
  "push",
  // Thread move (2026-12-07): on both machines.
  "move-begin",
  "move-commit",
  "move-abort",
] as const;
export const RemoteAuditKind = Schema.Literals(REMOTE_AUDIT_KINDS);
export type RemoteAuditKind = typeof RemoteAuditKind.Type;
export const RemoteAuditEntry = Schema.Struct({
  at: Schema.String,
  kind: RemoteAuditKind,
  accountId: Schema.NullOr(Schema.String),
  deviceId: Schema.NullOr(Schema.String),
  /** The account's name as this host stored it (revoked accounts included); null when none. */
  accountName: Schema.NullOr(Schema.String),
  /** The device's name as this host stored it (revoked devices included); null when none. */
  deviceName: Schema.NullOr(Schema.String),
  /** JSON for the access log's own rows; the line itself for `activity`. */
  detail: Schema.String,
});
export type RemoteAuditEntry = typeof RemoteAuditEntry.Type;

/** Spec-exact copy first, then plan-chosen copy (owner may reword). */
export const ACCOUNTS_COPY = {
  // spec, exact
  devices: "Devices",
  revokeDevice: "Remove",
  revokeAccount: "Remove person",
  resetIdentity: "Reset identity",
  chip: "{n} connected: {names}",
  connected: "{deviceName} connected",
  /** Spec 2026-12-11: a phone admitted by its Aftermath account (no QR, no approval click). */
  connectedByAccount: "{deviceName} connected with your account",
  // plan-chosen
  you: "you",
  pairedOn: "Paired {date}",
  loading: "Reading your devices…",
  noAccounts: "No devices yet. Add your iPhone or another Mac.",
  deviceConnected: "Connected",
  neverConnected: "Not connected yet",
  phoneNotifies: "Gets notifications from this Mac",
  phone: "iPhone",
  mac: "Mac",
  approvedByYou: "{device}, approved by you",
  noDevices: "No devices left",
  projectsTheyUse: "Projects they can use",
  more: "More for {name}",
  revokeDeviceTitle: "Remove {name}?",
  revokeDeviceConfirm: "It can no longer reach this Mac. To use it again, pair it once more.",
  revokeAccountTitle: "Remove {name}?",
  revokeAccountConfirm: "All of their devices lose access to this Mac now. To let them back in, pair again.",
  revokeFailed: "Could not remove it. Try again.",
  resetIdentityHint: "Replaces this Mac's key. Every paired Mac must pair again.",
  resetIdentityConfirm: "Reset this Mac's identity? Every paired Mac must pair again.",
  confirm: "Confirm",
  cancel: "Cancel",
  auditTitle: "Access log",
  auditEmpty: "Nothing yet",
  auditKinds: {
    pair: "Paired",
    deny: "Refused",
    grant: "Granted",
    ungrant: "Ungranted",
    connect: "Connected",
    disconnect: "Disconnected",
    revoke: "Revoked",
    "signed-out": "Signed out",
    reset: "Identity reset",
    activity: "Action",
    push: "Notified",
    "move-begin": "Move started",
    "move-commit": "Moved",
    "move-abort": "Move cancelled",
  },
} as const;

/** Host-only (access management): served on the loopback app, never to a remote caller. */
export const RemoteRpcs = RpcGroup.make(
  /** Turns the LAN listener and the advert on or off; On needs the owner signed in. */
  Rpc.make("SetRemoteAccess", {
    payload: { on: Schema.Boolean },
    error: Schema.Union([NotSignedIn, RemoteUnavailable, DbError]),
  }),
  /** Emits at once, then on every change. */
  Rpc.make("WatchRemoteHost", { payload: {}, success: RemoteHostState, error: DbError, stream: true }),
  /** The owner saw the notice: it goes. */
  Rpc.make("DismissRemoteNotice", { payload: {}, error: DbError }),
  /**
   * Host: opens the pairing window (`PAIRING_WINDOW_MS`; again: a fresh window). `/pair` answers
   * only while it is open; one approval, three refusals, Close, Off or a sign-out close it.
   */
  /** `phone`: "Pair a phone": the window also shows a QR code whose token makes the phone the owner's. */
  Rpc.make("OpenPairingWindow", { payload: { phone: Schema.optionalKey(Schema.Boolean) }, error: Schema.Union([NotSignedIn, RemoteOff, DbError]) }),
  Rpc.make("ClosePairingWindow", { payload: {}, error: DbError }),
  /**
   * Host: the owner's answer to the pending request. `grants` (project ids) and `sameAs` (an existing
   * account id) apply to another person only.
   */
  Rpc.make("DecidePairing", {
    payload: {
      requestId: Schema.String,
      decision: Schema.Literals(["approve", "deny"]),
      grants: Schema.Array(Schema.String),
      sameAs: Schema.optionalKey(Schema.String),
    },
    error: Schema.Union([NotFound, PairingNotConfirmed, DbError]),
  }),
  /** Client (this Mac only): the hosts its discovery sees, again on every change. */
  Rpc.make("WatchDiscoveredHosts", { payload: {}, success: Schema.Array(DiscoveredHost), error: DbError, stream: true }),
  /** Client (this Mac only): whether macOS lets this app reach the LAN Macs discovery sees, at once and on every change. */
  Rpc.make("WatchLocalNetwork", { payload: {}, success: LocalNetworkState, error: DbError, stream: true }),
  /** Client: pairs with the host at `address:port`; ends after `paired` or `refused`. */
  Rpc.make("StartPairing", {
    payload: { address: Schema.String, port: Schema.Number },
    success: PairingPhase,
    error: Schema.Union([NotSignedIn, RemoteUnavailable, DbError]),
    stream: true,
  }),
  /** Client: the codes differ ("Codes don't match"): the pairing in progress ends on both sides. */
  Rpc.make("RejectCode", { payload: { pairingId: Schema.String }, error: DbError }),
  /**
   * Client: the user saw the same code on both Macs ("Codes match"). The host is told, and this Mac
   * stores the host's pin only after this and the host owner's Approve.
   */
  Rpc.make("ConfirmCode", { payload: { pairingId: Schema.String }, error: DbError }),
  Rpc.make("ListPairedHosts", { payload: {}, success: Schema.Array(PairedHost), error: DbError }),
  /** Client: drops a paired host (its pin and device key). */
  Rpc.make("ForgetHost", { payload: { hostId: Schema.String }, error: DbError }),
  /** Client (this Mac only): the link to a paired host, at once and on every change; `NotFound` for an unpaired host. */
  Rpc.make("WatchRemoteLink", { payload: { hostId: Schema.String }, success: RemoteLink, error: Schema.Union([NotFound, DbError]), stream: true }),
  // Task 10: the owner's accounts view, revocation, identity reset and the access log.
  /** Host: the accounts paired with this Mac (live ones), at once and on every change. */
  Rpc.make("WatchRemoteAccounts", { payload: {}, success: Schema.Array(RemoteAccountView), error: DbError, stream: true }),
  /** Host: ends one device's pairing; its sockets close (`REMOTE_CLOSE.revoked`) within `REMOTE_REVOKE_REACH_MS`. */
  Rpc.make("RevokeDevice", { payload: { deviceId: Schema.String }, error: Schema.Union([NotFound, DbError]) }),
  /** Host: ends an account and every device of it. A later pairing of that person makes a new account. */
  Rpc.make("RevokeAccount", { payload: { accountId: Schema.String }, error: Schema.Union([NotFound, DbError]) }),
  /** Host: keeps the host id, replaces the key, ends every pairing (`REMOTE_CLOSE.identityReset`). */
  Rpc.make("ResetIdentity", { payload: {}, error: Schema.Union([RemoteUnavailable, DbError]) }),
  /** Host: the access log (`remote_audit`) and the attributed actions (`remote_activity`), newest first. */
  Rpc.make("ListRemoteAudit", { payload: { limit: Schema.Number }, success: Schema.Array(RemoteAuditEntry), error: DbError }),
  // Tailscale (2026-12-06 spec).
  /**
   * Host: Advanced → "Reachable on" and "Only my Tailscale devices". A change while On rebinds the
   * listener on the same port. The headless VPS refuses another reach than `tailscale-only`.
   */
  Rpc.make("SetRemoteReach", {
    payload: { reach: RemoteReach, sameUserCheck: Schema.Boolean },
    error: Schema.Union([RemoteUnavailable, DbError]),
  }),
  /**
   * Any signed device (`open`): the host's tailnet routes (the IPv4 tailnet addresses the listener
   * answers on, then the MagicDNS name; never IPv6, which is not bound), so a paired Mac can reach it
   * away from the LAN. Empty while remote access is off or `lan-only`.
   */
  Rpc.make("GetHostRoutes", { payload: {}, success: Schema.Array(HostRoute), error: DbError }),
  /** Any signed device (`open`): the host's contract version and name (iPhone spec §3). */
  Rpc.make("GetHostInfo", { payload: {}, success: HostInfo, error: DbError }),
);

/**
 * A host's window, on this Mac's own server (`/remote/<hostId>/local`, the window token): the link to
 * that host and the window's layout, kept here. The host id comes from the path, never the payload.
 */
export const RemoteWindowRpcs = RpcGroup.make(
  Rpc.make("WatchLink", { payload: {}, success: RemoteLink, error: Schema.Union([NotFound, DbError]), stream: true }),
  /** "Try now" while the link is down: dials the window's host at once. */
  Rpc.make("RetryLink", { payload: {}, error: Schema.Union([NotFound, DbError]) }),
  Rpc.make("GetWindowLayout", { payload: {}, success: Schema.NullOr(DockLayout), error: Schema.Union([NotFound, DbError]) }),
  /** The window's own host only (from the path): its pairing goes, its link ends `removed` (Task 8 fix round 1, M4). */
  Rpc.make("ForgetWindowHost", { payload: {}, error: Schema.Union([NotFound, DbError]) }),
  Rpc.make("SaveWindowLayout", {
    payload: { layout: SaveLayoutEnvelope },
    error: Schema.Union([NotFound, LayoutTooLarge, LayoutVersionUnsupported, DbError]),
  }),
  /**
   * Task 12: the host's report at `path` (its `OpenTestReport` answer, `/test-report?cap=…`) copied
   * to this Mac through the window's link; `url` is this Mac's own `/test-report?cap=…` for it.
   * `NotFound` when the host refuses it, the link is not up, or the page is too large.
   */
  Rpc.make("OpenHostTestReport", { payload: { path: Schema.String }, success: Schema.Struct({ url: Schema.String }), error: NotFound }),
  /** A design's screen from the host, shown by this Mac as its own designs are: an opaque frame that reaches no network. */
  Rpc.make("GrantDesignScreen", { payload: { html: Schema.String }, success: HtmlRenderGrant, error: NotFound }),
  /**
   * Thread move (pull): this Mac takes the host's idle thread (the window's host, from the path).
   * Answers once the move started; progress comes from `WatchHostMoves`.
   */
  Rpc.make("ContinueThreadHere", {
    payload: { threadId: Schema.String },
    success: Schema.Struct({ moveId: Schema.String }),
    error: Schema.Union([NotFound, ThreadMoveRefused, DbError]),
  }),
  /** This Mac's moves from the window's host, at once and on every change. */
  Rpc.make("WatchHostMoves", { payload: {}, success: Schema.Array(ThreadMoveView), error: Schema.Union([NotFound, DbError]), stream: true }),
  Rpc.make("CancelHostMove", { payload: { moveId: Schema.String }, error: Schema.Union([NotFound, DbError]) }),
);

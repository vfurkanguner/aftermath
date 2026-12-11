import { type ConnectError, PAIRING_REFUSALS, type PairingPhase, type PairingRefusal } from "@aftermath/contracts";

/*
 * How a pairing that did not go through is told (2026-12-11, two Macs on one Wi-Fi). Before, every
 * failure on this side (no account, a socket that never opened, no reply, a bad reply, an exception)
 * read as the other Mac's refusal "closed" ("isn't accepting pairings"), so the owner always blamed
 * the other Mac. Now only what the other Mac said is a `refused` phase; the rest is `failed`, with
 * the OS's own reason when the connection could not open.
 */

const HTTP_UNAUTHORIZED = 401;
/** A detail shown to the owner is cut to this many characters. */
const DETAIL_MAX = 120;

/** Node / `ws` codes for a connection that could not reach the host, by what the owner is told. */
const NO_ROUTE = new Set(["EHOSTUNREACH", "ENETUNREACH", "EHOSTDOWN", "ENETDOWN", "EADDRNOTAVAIL"]);
const REFUSED = new Set(["ECONNREFUSED", "ECONNRESET"]);
const TIMEOUT = new Set(["ETIMEDOUT", "ESOCKETTIMEDOUT"]);
const NOT_FOUND = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_FAIL"]);
/** `ws`'s own message when `handshakeTimeout` elapsed (it carries no code). */
const HANDSHAKE_TIMEOUT = /handshake has timed out/i;

const cut = (text: string): string => (text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX - 1)}…` : text);

/** What the OS said when a connection did not open; `detail` (the code or message) for `other`. */
export const connectErrorOf = (error: unknown): { readonly error: ConnectError; readonly detail?: string } => {
  const code = typeof (error as { code?: unknown } | null)?.code === "string" ? (error as { code: string }).code : undefined;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (code !== undefined) {
    if (NO_ROUTE.has(code)) return { error: "no-route" };
    if (REFUSED.has(code)) return { error: "refused" };
    if (TIMEOUT.has(code)) return { error: "timeout" };
    if (NOT_FOUND.has(code)) return { error: "not-found" };
  }
  if (HANDSHAKE_TIMEOUT.test(message)) return { error: "timeout" };
  const detail = code ?? message;
  return detail === "" ? { error: "other" } : { error: "other", detail: cut(detail) };
};

/** How opening the `/pair` socket ended when it did not open. */
export type OpenFailure =
  | { readonly kind: "error"; readonly error: unknown }
  /** The host answered HTTP instead of upgrading. */
  | { readonly kind: "http"; readonly status: number }
  | { readonly kind: "timeout" };

/**
 * The phase for a socket that did not open. A `401` is the host's own gate: its pairing window is
 * closed (`refused: closed`, "Click Pair a device there first"). Another HTTP answer is something
 * that does not speak `/pair` (another version, another app on that port).
 */
export const phaseOfOpenFailure = (failure: OpenFailure): PairingPhase => {
  if (failure.kind === "http") {
    return failure.status === HTTP_UNAUTHORIZED ? { phase: "refused", reason: "closed" } : { phase: "failed", reason: "incompatible", detail: `HTTP ${failure.status}` };
  }
  if (failure.kind === "timeout") return { phase: "failed", reason: "unreachable", error: "timeout" };
  const { error, detail } = connectErrorOf(failure.error);
  return detail === undefined ? { phase: "failed", reason: "unreachable", error } : { phase: "failed", reason: "unreachable", error, detail };
};

/**
 * The phase for the host's `{ refused }` answer: a known refusal is passed on; `version` (the host
 * does not speak this hello) is `incompatible`; a reason this Mac does not know is `unexpected`,
 * naming it.
 */
export const phaseOfRefusal = (value: unknown, hostName?: string): PairingPhase => {
  if (value === "version") return { phase: "failed", reason: "incompatible" };
  if ((PAIRING_REFUSALS as readonly unknown[]).includes(value)) {
    const reason = value as PairingRefusal;
    return hostName === undefined ? { phase: "refused", reason } : { phase: "refused", reason, hostName };
  }
  return { phase: "failed", reason: "unexpected", detail: cut(`the other Mac answered “${typeof value === "string" ? value : JSON.stringify(value) ?? "nothing"}”`) };
};

/** The other Mac answered the hello with something that is not a host hello: another protocol. */
export const BAD_REPLY: PairingPhase = { phase: "failed", reason: "incompatible" };

/**
 * The socket closed, or stayed silent for a step, before the host answered the hello. A host that
 * drops a request says `{ refused: "closed" }` first, so this is not its refusal.
 */
export const NO_REPLY: PairingPhase = { phase: "failed", reason: "unexpected", detail: "the other Mac ended the connection without an answer" };

/** An exception on this side. */
export const phaseOfException = (error: unknown): PairingPhase => {
  const message = error instanceof Error ? error.message : String(error);
  return message === "" ? { phase: "failed", reason: "unexpected" } : { phase: "failed", reason: "unexpected", detail: cut(message) };
};

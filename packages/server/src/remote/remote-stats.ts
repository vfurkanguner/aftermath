import type { Timing } from "@aftermath/contracts";
import { makeTimingRing } from "../chat/hub.js";

/*
 * Remote access's diagnostics (Task 13, `GetDiagnostics.remote`, E2E perf only): the host's
 * per-request signature check (the LAN guard's `verifyRequest`: the device lookup, the clock and
 * nonce checks, the Ed25519 verify) and its per-call access/grant resolution (the access guard,
 * from entry to the handler's start), each a bounded ring of durations; and the size of the
 * replay-guard nonce set. Module-level, like `mcpShareStats`: one remote service per server.
 */

const signature = makeTimingRing();
const access = makeTimingRing();
let nonceSize: () => number = () => 0;

export const recordSignatureCheck = (ms: number): void => signature.record(ms);
export const recordAccessCheck = (ms: number): void => access.record(ms);
/** The remote service names its nonce set's size once it makes it. */
export const watchNonceSet = (size: () => number): void => {
  nonceSize = size;
};

/*
 * Cloud 3: whether a person is using this host remotely. Every authenticated remote call (past
 * the signature check, at the access guard) counts while it lives, streams included: an open
 * remote window holds its watch streams. A managed host's heartbeat reports it active then, and
 * for a while after the last call ended, so the control plane does not stop it under someone.
 */
let liveCalls = 0;
let lastCallAt = 0;
export const remoteCallOpened = (now: number = Date.now()): void => {
  liveCalls += 1;
  lastCallAt = now;
};
export const remoteCallClosed = (now: number = Date.now()): void => {
  liveCalls = Math.max(0, liveCalls - 1);
  lastCallAt = now;
};
/**
 * On what a paired Mac's link asks by itself (its health, its workspace, for as long as the link is
 * up): no sign of a person, or a host whose thread a Mac follows would never sleep.
 */
export const BACKGROUND_CALL: ReadonlyArray<readonly [string, string]> = [["aftermath-background", "1"]];
export const isBackgroundCall = (headers: Readonly<Record<string, string | undefined>>): boolean => headers[BACKGROUND_CALL[0]![0]] !== undefined;

/** A person did something here that was no call of a window (a message over the thread-move routes). */
export const remoteUsed = (now: number = Date.now()): void => {
  lastCallAt = now;
};
/** Remote calls live now, and when one last started or ended (ms; 0: never). */
export const remotePresence = (): { readonly liveCalls: number; readonly lastCallAt: number } => ({ liveCalls, lastCallAt });

export const remoteStats = (): { readonly nonces: number; readonly signatureCheckMs: Timing; readonly accessCheckMs: Timing } => ({
  nonces: nonceSize(),
  signatureCheckMs: signature.timing(),
  accessCheckMs: access.timing(),
});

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

export const remoteStats = (): { readonly nonces: number; readonly signatureCheckMs: Timing; readonly accessCheckMs: Timing } => ({
  nonces: nonceSize(),
  signatureCheckMs: signature.timing(),
  accessCheckMs: access.timing(),
});

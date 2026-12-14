import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { MACHINE_KINDS, type MachineKind, REMOTE_DIAL_TIMEOUT_MS } from "@aftermath/contracts";
import { dialRoute, type RemoteRoute } from "../remote/dialer.js";
import { initiateWith, NoiseRefused, noisePrologue } from "../remote/noise-duplex.js";
import { noisePubBytes, noiseStaticOf } from "../remote/noise-keys.js";
import { hostTokenNonce } from "../remote/account-verify.js";

/*
 * This Mac admitted by a cloud host or own server (Cloud 2): the client half of
 * `account-admission.ts`. A fresh Ed25519 device key is made for that host (its Noise static derived
 * from it, as for a paired Mac); message 1 carries a host admission token minted for this host and
 * this static (`/host-token`), this Mac's name, device key and (an own
 * server nobody claimed yet) the claim code, encrypted to the host static pinned from the account
 * directory or the pair link. Message 2 answers the device id and the host's Ed25519 key, name and
 * kind. The handshake authenticates the host: only the holder of the pinned static can answer. What
 * the caller stores is an ordinary pairing row (the link manager then dials it like any host).
 */

export interface AdmitRequest {
  readonly hostId: string;
  /** The host's Noise static (base64url), from the directory or the pair link. */
  readonly hostNoisePub: string;
  readonly route: RemoteRoute;
  /** The host admission token for this host and the given nonce (the SHA-256 of this Mac's new Noise static). */
  readonly token: (nonce: string) => Promise<string | undefined>;
  readonly deviceName: string;
  readonly claim?: string | undefined;
  /** Cloud 4d: this app's version (a team's host refuses one below the team's minimum). */
  readonly appVersion?: string | undefined;
  readonly timeoutMs?: number | undefined;
  /** Tests: the dial (a direct route's WebSocket otherwise). */
  readonly dial?: ((route: RemoteRoute) => Promise<import("node:stream").Duplex>) | undefined;
}

export interface Admitted {
  readonly deviceId: string;
  readonly deviceKey: KeyObject;
  readonly hostPub: string;
  readonly hostName: string;
  readonly machineKind: MachineKind;
}

/** Why the admission did not finish: the route never answered, or the host dropped the handshake. */
export class AdmitFailed extends Error {
  constructor(readonly reason: "unreachable" | "refused" | "bad-key" | "no-token") {
    super(`admission ${reason}`);
  }
}

const B64URL_32 = /^[A-Za-z0-9_-]{43}$/;

/** Message 2's payload, checked; undefined when it is not an admission answer. */
export const parseAdmitted = (reply: Buffer): Omit<Admitted, "deviceKey"> | undefined => {
  try {
    const m = JSON.parse(reply.toString("utf8")) as Record<string, unknown>;
    if (m.v !== 1 || typeof m.deviceId !== "string" || m.deviceId === "" || m.deviceId.length > 128) return undefined;
    if (typeof m.hostPub !== "string" || !B64URL_32.test(m.hostPub)) return undefined;
    if (typeof m.hostName !== "string" || m.hostName.trim() === "" || m.hostName.length > 100) return undefined;
    const kind = (MACHINE_KINDS as readonly unknown[]).includes(m.machineKind) && m.machineKind !== "this-mac" ? (m.machineKind as MachineKind) : "server";
    return { deviceId: m.deviceId, hostPub: m.hostPub, hostName: m.hostName.trim(), machineKind: kind };
  } catch {
    return undefined;
  }
};

export const admitToHost = async (r: AdmitRequest): Promise<Admitted> => {
  const rs = noisePubBytes(r.hostNoisePub);
  if (rs === undefined) throw new AdmitFailed("bad-key");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const devicePub = (publicKey.export({ format: "jwk" }) as { x: string }).x;
  const s = noiseStaticOf(privateKey);
  const idToken = await r.token(hostTokenNonce(s.publicKey.toString("base64url")));
  if (idToken === undefined) throw new AdmitFailed("no-token");
  const payload = Buffer.from(
    JSON.stringify({ v: 1, keyAlg: "ed25519", idToken, deviceName: r.deviceName, devicePub, ...(r.claim === undefined ? {} : { claim: r.claim }), ...(r.appVersion === undefined ? {} : { appVersion: r.appVersion }) }),
    "utf8",
  );
  let socket;
  try {
    socket = await (r.dial ?? dialRoute)(r.route);
  } catch {
    throw new AdmitFailed("unreachable");
  }
  try {
    const { duplex, reply } = await initiateWith(socket, {
      prologue: noisePrologue(r.hostId),
      s,
      rs,
      timeoutMs: r.timeoutMs ?? REMOTE_DIAL_TIMEOUT_MS,
      payload,
    });
    duplex.destroy();
    const admitted = parseAdmitted(reply);
    if (admitted === undefined) throw new AdmitFailed("refused");
    return { ...admitted, deviceKey: privateKey };
  } catch (e) {
    if (e instanceof AdmitFailed) throw e;
    // A dropped handshake: the host refused (another account, a bad claim, a removed key) — or a
    // host that is not the pinned one (it cannot answer message 1 at all).
    throw new AdmitFailed(e instanceof NoiseRefused ? "refused" : "unreachable");
  }
};

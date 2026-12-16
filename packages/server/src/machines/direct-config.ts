import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

/*
 * Cloud 2: a cloud host's or own server's public endpoint, from its environment (the headless image):
 *
 *   AFTERMATH_DIRECT_PORT         the port the endpoint listens on (all interfaces); unset: no endpoint
 *   AFTERMATH_DIRECT_PUBLIC       required with the port: `host[:port]` clients dial (the pair link's
 *                                 address; port 443 when omitted)
 *   AFTERMATH_MACHINE_KIND        `server` (default: an own server, claimed by its pair link) or `cloud`
 *   AFTERMATH_DIRECT_TLS_CERT     optional, absolute: PEM certificate file (the endpoint terminates TLS)
 *   AFTERMATH_DIRECT_TLS_KEY      optional, absolute: its PEM key (both or neither)
 *   AFTERMATH_DIRECT_TRUST_PROXY  `1`: a TLS proxy in front sets `X-Forwarded-For` (the rate limit's address)
 *   AFTERMATH_DIRECT_HOST         optional: `127.0.0.1` or `::1` binds the endpoint to loopback only (a
 *                                 server reached through an SSH tunnel opens nothing on the network)
 *
 * Without TLS files the endpoint speaks plain WebSocket and expects a TLS-terminating proxy in front
 * (clients always dial `wss://` except to a loopback address). A wrong value is reported by name,
 * never by value, and leaves the endpoint off.
 */

export interface DirectConfig {
  readonly host: string;
  readonly port: number;
  readonly publicAddress: string;
  readonly publicPort: number;
  readonly machineKind: "cloud" | "server";
  readonly tls: { readonly key: Buffer; readonly cert: Buffer } | undefined;
  readonly trustProxy: boolean;
}

const ALL_INTERFACES = "0.0.0.0";
const PORT_MAX = 65_535;

const portOf = (text: string): number | undefined => {
  const n = Number(text);
  return /^\d+$/.test(text) && n >= 1 && n <= PORT_MAX ? n : undefined;
};

export const directConfigOf = (
  env: NodeJS.ProcessEnv,
  read: (path: string) => Buffer = (p) => readFileSync(p),
): { readonly direct: DirectConfig | undefined; readonly problem: string | undefined } => {
  const off = (problem: string) => ({ direct: undefined, problem });
  const rawPort = env.AFTERMATH_DIRECT_PORT ?? "";
  if (rawPort === "") return { direct: undefined, problem: undefined };
  const port = portOf(rawPort);
  if (port === undefined) return off("AFTERMATH_DIRECT_PORT must be a port number (1-65535)");
  const pub = (env.AFTERMATH_DIRECT_PUBLIC ?? "").trim();
  const m = /^(\[[^\]]+\]|[^:/\s]+)(?::(\d+))?$/.exec(pub);
  const publicPort = m?.[2] === undefined ? 443 : portOf(m[2]);
  if (m === null || publicPort === undefined) return off("AFTERMATH_DIRECT_PUBLIC must be host[:port], the address clients dial");
  const bind = env.AFTERMATH_DIRECT_HOST ?? "";
  if (bind !== "" && bind !== "127.0.0.1" && bind !== "::1") return off("AFTERMATH_DIRECT_HOST must be 127.0.0.1 or ::1 (unset: all interfaces)");
  const kind = env.AFTERMATH_MACHINE_KIND ?? "server";
  if (kind !== "server" && kind !== "cloud") return off("AFTERMATH_MACHINE_KIND must be server or cloud");
  const certPath = env.AFTERMATH_DIRECT_TLS_CERT ?? "";
  const keyPath = env.AFTERMATH_DIRECT_TLS_KEY ?? "";
  let tls: DirectConfig["tls"];
  if (certPath !== "" || keyPath !== "") {
    if (!isAbsolute(certPath) || !isAbsolute(keyPath)) return off("AFTERMATH_DIRECT_TLS_CERT and AFTERMATH_DIRECT_TLS_KEY must both be absolute paths");
    try {
      tls = { cert: read(certPath), key: read(keyPath) };
    } catch {
      return off("AFTERMATH_DIRECT_TLS_CERT or AFTERMATH_DIRECT_TLS_KEY could not be read");
    }
  }
  return {
    direct: {
      host: bind === "" ? ALL_INTERFACES : bind,
      port,
      publicAddress: m[1]!.replace(/^\[|\]$/g, ""),
      publicPort,
      machineKind: kind,
      tls,
      trustProxy: env.AFTERMATH_DIRECT_TRUST_PROXY === "1",
    },
    problem: undefined,
  };
};

/*
 * Hosts' own names: an A record per host in a zone of ours at Cloudflare. `sslip.io` stays each
 * host's second name (`hetzner.ts`), so a record that could not be made, or a certificate that is
 * not there yet, never keeps a host from being reached.
 */

const API = "https://api.cloudflare.com/client/v4";
const WAIT_MS = 8_000;
/** For all of `ensure`: a host being made waits for it, and its work is cut off after 30 s. */
const ENSURE_MS = 4_000;

export interface HostNames {
  readonly domain: string;
  /** The name points at the address; throws when that could not be done. */
  readonly ensure: (name: string, ip: string) => Promise<void>;
  /** No record has the name any more; throws when that is not sure. */
  readonly remove: (name: string) => Promise<void>;
}

export const cloudflareNames = (o: { domain: string; zoneId: string; token: string; fetch: typeof fetch }): HostNames => {
  const call = async <T>(method: string, path: string, signal: AbortSignal, body?: unknown): Promise<T> => {
    const response = await o.fetch(`${API}/zones/${o.zoneId}/dns_records${path}`, {
      method,
      signal,
      headers: { authorization: `Bearer ${o.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (method === "DELETE" && response.status === 404) return undefined as T;
    const parsed = (await response.json().catch(() => null)) as { success?: boolean; result?: T; errors?: { code?: number }[] } | null;
    if (!response.ok || parsed?.success !== true) throw new Error(`Cloudflare DNS: HTTP ${response.status} (${parsed?.errors?.[0]?.code ?? "no code"})`);
    return parsed.result as T;
  };
  const recordsOf = (name: string, signal: AbortSignal) => call<{ id: string; content: string }[]>("GET", `?type=A&name=${encodeURIComponent(name)}`, signal);
  return {
    domain: o.domain,
    ensure: async (name, ip) => {
      const signal = AbortSignal.timeout(ENSURE_MS);
      const had = await recordsOf(name, signal);
      if (had.some((r) => r.content === ip)) return;
      // Not through Cloudflare's proxy: the host has its own certificate.
      const record = { type: "A", name, content: ip, ttl: 60, proxied: false };
      if (had[0] !== undefined) await call("PATCH", `/${had[0].id}`, signal, record);
      else await call("POST", "", signal, record);
    },
    remove: async (name) => {
      for (const { id } of await recordsOf(name, AbortSignal.timeout(WAIT_MS))) await call("DELETE", `/${id}`, AbortSignal.timeout(WAIT_MS));
    },
  };
};

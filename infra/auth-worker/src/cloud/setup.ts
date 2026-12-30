import type { Env } from "../env.js";
import { cloudflareNames } from "./dns.js";
import { hetznerProvider } from "./hetzner.js";
import type { CloudProvider } from "./provider.js";
import { warmPool } from "./warm.js";

/** Hosts' public names when `CLOUD_HOST_DOMAIN` is unset: `<ip with dashes>.sslip.io`. */
export const DEFAULT_HOST_DOMAIN = "sslip.io";

/** `CLOUD_OWN_DOMAIN`, once it can be written to: hosts' first name is on it. */
const ownDomain = (env: Env) => {
  const [domain, zoneId, token] = [env.CLOUD_OWN_DOMAIN?.trim(), env.CLOUD_DNS_ZONE_ID?.trim(), env.CLOUD_DNS_TOKEN?.trim()];
  return domain && zoneId && token ? { domain, zoneId, token } : undefined;
};

/** Where a host's devices look for it, best first: a host on our own domain answers on its second name too. */
export const hostAddresses = (env: Env, publicHost: string): string[] => {
  const own = env.CLOUD_OWN_DOMAIN?.trim();
  const backup = own && publicHost.endsWith(`.${own}`) ? `${publicHost.slice(0, -own.length)}${env.CLOUD_HOST_DOMAIN?.trim() || DEFAULT_HOST_DOMAIN}` : null;
  return backup === null ? [publicHost] : [publicHost, backup];
};

/**
 * The provider this deployment is set up with: Hetzner Cloud when `HETZNER_TOKEN` is set (README
 * "Cloud hosts"), else none (the cloud routes answer 503 "cloud is not set up").
 */
export const providerFromEnv = (env: Env, fetchFn: typeof fetch): CloudProvider | null => {
  const token = env.HETZNER_TOKEN?.trim();
  if (token === undefined || token === "") return null;
  const own = ownDomain(env);
  return hetznerProvider({
    token,
    fetch: fetchFn,
    serverTypes: { standard: env.HETZNER_SERVER_TYPES, large: env.HETZNER_SERVER_TYPES_LARGE },
    locations: env.HETZNER_LOCATIONS,
    osImage: env.HETZNER_OS_IMAGE,
    // A public name is what lets Caddy get a certificate clients verify; sslip.io resolves
    // `<ip with dashes>.sslip.io` to that IP by itself, so it is the default.
    hostDomain: env.CLOUD_HOST_DOMAIN?.trim() || DEFAULT_HOST_DOMAIN,
    names: own === undefined ? undefined : cloudflareNames({ ...own, fetch: fetchFn }),
    deployment: env.CLOUD_DEPLOYMENT,
    warm: warmPool(env),
  });
};

import type { Env } from "../env.js";
import { hetznerProvider } from "./hetzner.js";
import type { CloudProvider } from "./provider.js";

/** Hosts' public names when `CLOUD_HOST_DOMAIN` is unset: `<ip with dashes>.sslip.io`. */
export const DEFAULT_HOST_DOMAIN = "sslip.io";

/**
 * The provider this deployment is set up with: Hetzner Cloud when `HETZNER_TOKEN` is set (README
 * "Cloud hosts"), else none (the cloud routes answer 503 "cloud is not set up").
 */
export const providerFromEnv = (env: Env, fetchFn: typeof fetch): CloudProvider | null => {
  const token = env.HETZNER_TOKEN?.trim();
  if (token === undefined || token === "") return null;
  return hetznerProvider({
    token,
    fetch: fetchFn,
    serverTypes: { standard: env.HETZNER_SERVER_TYPES, large: env.HETZNER_SERVER_TYPES_LARGE },
    locations: env.HETZNER_LOCATIONS,
    osImage: env.HETZNER_OS_IMAGE,
    // A public name is what lets Caddy get a certificate clients verify; sslip.io resolves
    // `<ip with dashes>.sslip.io` to that IP by itself, so it is the default.
    hostDomain: env.CLOUD_HOST_DOMAIN?.trim() || DEFAULT_HOST_DOMAIN,
    deployment: env.CLOUD_DEPLOYMENT,
  });
};

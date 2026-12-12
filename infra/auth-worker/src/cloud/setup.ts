import type { Env } from "../env.js";
import { hetznerProvider } from "./hetzner.js";
import type { CloudProvider } from "./provider.js";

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
    serverTypes: env.HETZNER_SERVER_TYPES,
    locations: env.HETZNER_LOCATIONS,
    osImage: env.HETZNER_OS_IMAGE,
    hostDomain: env.CLOUD_HOST_DOMAIN,
  });
};

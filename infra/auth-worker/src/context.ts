import type { Env } from "./env.js";
import type { SigningKeys } from "./jose.js";
import type { CloudProvider } from "./cloud/provider.js";

/** What every route gets: the request, the deployment, the clock and outbound fetch (both injectable for tests). */
export interface Ctx {
  request: Request;
  url: URL;
  env: Env;
  keys: SigningKeys;
  /** This Worker's origin: the `iss` of every token. */
  issuer: string;
  nowS: number;
  fetch: typeof fetch;
  /** The cloud host provider, or null when this deployment has none (cloud routes answer 503). */
  cloud: CloudProvider | null;
}

/** A pending authorization request, carried signed through the sign-in pages and providers. */
export interface AuthRequest {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  nonce?: string;
}

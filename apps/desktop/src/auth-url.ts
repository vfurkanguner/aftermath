/*
 * Account sign-in (spec 2026-12-11, "Desktop"): the auth Worker's public URL. A runtime
 * `AFTERMATH_AUTH_URL` wins (development, the E2E fake Worker), then the one the build baked in
 * (`vite.config.ts`), then Aftermath's own Worker (`DEFAULT_AUTH_URL`), so a released build signs in
 * with no setup. `none` (runtime or baked) turns account sign-in off (passkeys and QR pairing still
 * work); the E2E runner launches every app with it unless a spec points it at its fake Worker. The
 * server checks the form (`authUrlOf`): an https origin, or loopback http.
 */

declare const __AFTERMATH_AUTH_URL__: string | undefined;

/** Aftermath's auth Worker (`infra/auth-worker`, deployed by CI). The iPhone app has the same default. */
export const DEFAULT_AUTH_URL = "https://auth.getaftermath.co";

/** The value of `AFTERMATH_AUTH_URL` that means: no account sign-in. */
export const AUTH_URL_OFF = "none";

export const resolveAuthUrl = (env: NodeJS.ProcessEnv = process.env, baked: string | undefined = typeof __AFTERMATH_AUTH_URL__ === "string" ? __AFTERMATH_AUTH_URL__ : undefined): string | undefined => {
  const chosen = [env.AFTERMATH_AUTH_URL, baked].map((v) => (v ?? "").trim()).find((v) => v !== "") ?? DEFAULT_AUTH_URL;
  return chosen.toLowerCase() === AUTH_URL_OFF ? undefined : chosen;
};

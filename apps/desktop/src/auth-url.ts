/*
 * Account sign-in (spec 2026-12-11, "Desktop"): the auth Worker's public URL. The build bakes in
 * `AFTERMATH_AUTH_URL` (`vite.config.ts`); a runtime `AFTERMATH_AUTH_URL` wins (development, the
 * E2E fake Worker). Neither set: no account sign-in anywhere in the app (passkeys and QR pairing
 * still work). The server checks the form (`authUrlOf`): an https origin, or loopback http.
 */

declare const __AFTERMATH_AUTH_URL__: string | undefined;

export const resolveAuthUrl = (env: NodeJS.ProcessEnv = process.env, baked: string | undefined = typeof __AFTERMATH_AUTH_URL__ === "string" ? __AFTERMATH_AUTH_URL__ : undefined): string | undefined => {
  const runtime = (env.AFTERMATH_AUTH_URL ?? "").trim();
  if (runtime !== "") return runtime;
  const built = (baked ?? "").trim();
  return built === "" ? undefined : built;
};

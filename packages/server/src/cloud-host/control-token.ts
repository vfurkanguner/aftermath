/*
 * Cloud 3: a managed cloud host's control token (`AFTERMATH_CONTROL_TOKEN`, set by the control
 * plane as a provider secret). The headless entry takes it from the environment at once and deletes
 * it there, so nothing the server starts (agents, terminals, setup scripts) inherits it; the boot
 * reads it from here. Unset on a Mac and on an own server: no control plane, no heartbeat.
 */

export const CONTROL_TOKEN_ENV = "AFTERMATH_CONTROL_TOKEN";

let held: string | undefined;

/** Moves the token out of `env` (headless entry only). */
export const takeControlToken = (env: NodeJS.ProcessEnv): void => {
  const value = env[CONTROL_TOKEN_ENV]?.trim();
  delete env[CONTROL_TOKEN_ENV];
  held = value === undefined || value === "" ? undefined : value;
};

export const controlToken = (): string | undefined => held;

import { REMOTE_HOST_ID_PATTERN } from "@aftermath/contracts";

/*
 * Cloud 3: a managed cloud host's control token (`AFTERMATH_CONTROL_TOKEN`, set by the control
 * plane as a provider secret). The headless entry takes it from the environment at once and deletes
 * it there, so nothing the server starts (agents, terminals, setup scripts) inherits it; the boot
 * reads it from here. Unset on a Mac and on an own server: no control plane, no heartbeat.
 */

export const CONTROL_TOKEN_ENV = "AFTERMATH_CONTROL_TOKEN";

let held: string | undefined;

/** The file in the secrets folder a managed host's first boot writes it to (cloud-init, 0600). */
export const CONTROL_TOKEN_FILE = "control-token";

/**
 * Moves the token out of `env` (headless entry only); without it there, `fromFile` (the secrets
 * folder's `control-token`, read with the folder's permission checks) is asked.
 */
export const takeControlToken = (env: NodeJS.ProcessEnv, fromFile?: () => string | undefined): void => {
  const value = env[CONTROL_TOKEN_ENV]?.trim();
  delete env[CONTROL_TOKEN_ENV];
  const chosen = value === undefined || value === "" ? fromFile?.()?.trim() : value;
  held = chosen === undefined || chosen === "" ? undefined : chosen;
};

export const controlToken = (): string | undefined => held;

/** The id the control plane gave this host; none on an older one, or when it is not an id a client takes. */
export const cloudHostId = (env: NodeJS.ProcessEnv): string | undefined => {
  const id = env.AFTERMATH_HOST_ID?.trim() ?? "";
  return REMOTE_HOST_ID_PATTERN.test(id) ? id : undefined;
};

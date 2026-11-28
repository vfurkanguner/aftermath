import { homedir } from "node:os";
import { join } from "node:path";
import { DIAGNOSTICS_ENV } from "@aftermath/contracts";

export const DEFAULT_DATA_DIR = join(homedir(), "Library", "Application Support", "Aftermath");
export const LOOPBACK_HOST = "127.0.0.1";
export const FAIL_BOOT_FLAG = "1";
/** Read by the standalone entry only; a utilityProcess server gets its token over parentPort. */
export const TOKEN_ENV = "AFTERMATH_TOKEN";
/** Bind a random free port. */
export const RANDOM_PORT = 0;

/** Non-secret settings. The token never comes from here (see `Launch`). */
export interface ServerConfig {
  readonly dataDir: string;
  readonly version: string;
  readonly failBoot: boolean;
  /** Absolute fixtures dir of the scripted fake agent (E2E only); unset means the real SDK. */
  readonly scriptedAgentDir: string | undefined;
  /** Serve `GetDiagnostics` (E2E only); the desktop strips the env in a packaged app. */
  readonly diagnostics: boolean;
  /**
   * E2E only (honoured only with the scripted agent): replaces the size-aware `worktree remove`
   * timeout, so a test can stop a removal part-way. The desktop strips it in a packaged app.
   */
  readonly removeTimeoutMs: number | undefined;
}

/** Per-launch values handed over by the entry point, never left in `process.env`. */
export interface Launch {
  readonly token: string | undefined;
  readonly port?: number;
}

export const readConfig = (env: NodeJS.ProcessEnv): ServerConfig => ({
  dataDir: env.AFTERMATH_DATA_DIR || DEFAULT_DATA_DIR,
  version: env.AFTERMATH_VERSION || "0.0.0",
  failBoot: env.AFTERMATH_TEST_FAIL_BOOT === FAIL_BOOT_FLAG,
  scriptedAgentDir: env.AFTERMATH_TEST_SCRIPTED_AGENT || undefined,
  diagnostics: env[DIAGNOSTICS_ENV] === "1",
  removeTimeoutMs: testRemoveTimeout(env),
});

/** `AFTERMATH_TEST_REMOVE_TIMEOUT_MS`: a positive integer, and only beside the scripted agent. */
const testRemoveTimeout = (env: NodeJS.ProcessEnv): number | undefined => {
  if (!env.AFTERMATH_TEST_SCRIPTED_AGENT) return undefined;
  const n = Number.parseInt(env.AFTERMATH_TEST_REMOVE_TIMEOUT_MS ?? "", 10);
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

/** Under the data dir: committed attachment files, `<id>.<ext>`. Created `0700`. */
export const ATTACHMENTS_DIR = "attachments";
/** Under `ATTACHMENTS_DIR`: in-progress uploads, `<id>`. Emptied at boot. */
export const PARTIAL_DIR = ".partial";
/** A committed attachment never sent within this long is collected at the next boot (24 h). */
export const PENDING_TTL_MS = 86_400_000;
/**
 * An upload with no chunk for this long is dropped (60 s): a 512 KiB chunk never takes that
 * long on loopback, and an abandoned upload must not hold a slot for long.
 */
export const UPLOAD_IDLE_MS = 60_000;
/** Live media capabilities kept in memory; the least recently used is evicted past this. */
export const MAX_GRANTS = 4096;
/** In-progress uploads one server holds at once; Begin past this is rejected `too-many`. */
export const MAX_PENDING_UPLOADS = 16;
/** Total declared bytes of in-progress uploads (1 GiB); Begin past this is rejected `too-many`. */
export const MAX_PENDING_UPLOAD_BYTES = 1_073_741_824;
/**
 * How long shutdown waits for open HTTP connections (a `/files` range a video is still
 * reading) before cutting them. Every client recovers from a drop and `/files` GETs are
 * idempotent, so a long drain would only keep the port unserved across a respawn.
 */
export const GRACEFUL_SHUTDOWN_MS = 1_000;

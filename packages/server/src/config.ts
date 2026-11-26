import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_DATA_DIR = join(homedir(), "Library", "Application Support", "Aftermath");
export const LOOPBACK_HOST = "127.0.0.1";
export const FAIL_BOOT_FLAG = "1";

export interface ServerConfig {
  readonly token: string | undefined;
  readonly dataDir: string;
  readonly version: string;
  readonly failBoot: boolean;
}

export const readConfig = (env: NodeJS.ProcessEnv): ServerConfig => ({
  token: env.AFTERMATH_TOKEN || undefined,
  dataDir: env.AFTERMATH_DATA_DIR || DEFAULT_DATA_DIR,
  version: env.AFTERMATH_VERSION || "0.0.0",
  failBoot: env.AFTERMATH_TEST_FAIL_BOOT === FAIL_BOOT_FLAG,
});

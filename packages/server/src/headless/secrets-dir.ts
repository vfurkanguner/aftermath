import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DATA_KEY_BYTES, McpSecrets, type SERVER_TO_SHELL, type SHELL_TO_SERVER } from "@aftermath/contracts";
import { Effect, Queue, Schema, Stream } from "effect";
import { HEADLESS_SECRETS_DIR } from "../config.js";
import type { ShellPortShape } from "../notify/shell-port.js";

/*
 * Cloud 1: on a Linux host there is no Keychain. The secrets the desktop main keeps there live in
 * one folder on the data volume instead, readable by the server's user only:
 *
 *   <secrets dir>/            0700
 *     token                   0600  the server's access token (written by whoever deploys the host)
 *     data-key                0600  the data key (base64), made on the first boot
 *     account-token           0600  the Worker refresh token (sign-in), absent when signed out
 *     mcp-secrets.json        0600  the managed MCP servers' secret values
 *
 * A folder or file that the group or others may read or write, or that is a symlink, refuses the
 * boot (as ssh refuses a loose key). Values are never logged. The folder sits in the data dir by
 * default, which every sandboxed agent command is denied reading (`sandbox/policy.ts`).
 */

export const SECRETS_DIR_NAME = HEADLESS_SECRETS_DIR;
export const SECRETS_DIR_MODE = 0o700;
export const SECRET_FILE_MODE = 0o600;
export const TOKEN_FILE = "token";
export const DATA_KEY_FILE = "data-key";
export const ACCOUNT_TOKEN_FILE = "account-token";
export const MCP_SECRETS_FILE = "mcp-secrets.json";
/** The bits that must be clear: anything for the group or others. */
const LOOSE_BITS = 0o077;
/** The shortest access token accepted (the desktop's are 32 random bytes, hex). */
export const TOKEN_MIN_LENGTH = 32;

export class SecretsError extends Error {
  override readonly name = "SecretsError";
}

const errnoOf = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : undefined;

/** Refuses a path the group or others can reach, or a symlink. Missing: false. */
const checkTight = (path: string, what: "dir" | "file"): boolean => {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (errnoOf(error) === "ENOENT") return false;
    throw new SecretsError(`secrets-unreadable: cannot read the ${what} ${what === "dir" ? "folder" : "file"} ${baseName(path)}`);
  }
  if (stat.isSymbolicLink()) throw new SecretsError(`secrets-symlink: ${baseName(path)} is a symlink`);
  if (what === "dir" ? !stat.isDirectory() : !stat.isFile()) throw new SecretsError(`secrets-shape: ${baseName(path)} is not a ${what === "dir" ? "folder" : "file"}`);
  if ((stat.mode & LOOSE_BITS) !== 0) {
    throw new SecretsError(`secrets-permissions: ${baseName(path)} must be readable by its owner only (chmod ${what === "dir" ? "700" : "600"})`);
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new SecretsError(`secrets-owner: ${baseName(path)} belongs to another user`);
  }
  return true;
};

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** Creates the secrets folder (0700) if missing, and checks it. */
export const ensureSecretsDir = (dir: string): void => {
  if (!checkTight(dir, "dir")) {
    mkdirSync(dir, { recursive: true, mode: SECRETS_DIR_MODE });
    chmodSync(dir, SECRETS_DIR_MODE);
    checkTight(dir, "dir");
  }
};

/** One secret file's text (trimmed), or undefined when it does not exist. Loose permissions throw. */
export const readSecret = (dir: string, name: string): string | undefined => {
  const path = join(dir, name);
  if (!checkTight(path, "file")) return undefined;
  return readFileSync(path, "utf8").trim();
};

/** Writes a secret file atomically (temp file 0600, fsync, rename). */
export const writeSecret = (dir: string, name: string, value: string): void => {
  const path = join(dir, name);
  const temp = join(dir, `.${name}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  const fd = openSync(temp, "wx", SECRET_FILE_MODE);
  try {
    writeSync(fd, value);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
};

export const removeSecret = (dir: string, name: string): void => rmSync(join(dir, name), { force: true });

export interface HeadlessSecrets {
  readonly token: string;
  readonly dataKey: string;
  readonly accountToken: string | undefined;
  readonly mcpSecrets: McpSecrets | undefined;
  /** The data key was made on this boot (first boot of the volume). */
  readonly madeDataKey: boolean;
}

const decodeMcpSecrets = Schema.decodeUnknownSync(McpSecrets);

/**
 * Reads the boot's secrets from `dir` (and `envToken`, which wins over the token file). Refuses
 * without an access token; makes the data key on a volume's first boot.
 */
export const loadHeadlessSecrets = (dir: string, envToken: string | undefined): HeadlessSecrets => {
  ensureSecretsDir(dir);
  const token = envToken !== undefined && envToken !== "" ? envToken : readSecret(dir, TOKEN_FILE);
  if (token === undefined || token === "") {
    throw new SecretsError(`no-token: set AFTERMATH_TOKEN or write the access token to <secrets>/${TOKEN_FILE} (0600)`);
  }
  if (token.length < TOKEN_MIN_LENGTH) throw new SecretsError(`token-short: the access token must be at least ${TOKEN_MIN_LENGTH} characters`);
  let dataKey = readSecret(dir, DATA_KEY_FILE);
  let madeDataKey = false;
  if (dataKey === undefined) {
    dataKey = randomBytes(DATA_KEY_BYTES).toString("base64");
    writeSecret(dir, DATA_KEY_FILE, dataKey);
    madeDataKey = true;
  }
  const accountToken = readSecret(dir, ACCOUNT_TOKEN_FILE);
  const mcpText = readSecret(dir, MCP_SECRETS_FILE);
  let mcpSecrets: McpSecrets | undefined;
  if (mcpText !== undefined && mcpText !== "") {
    try {
      mcpSecrets = decodeMcpSecrets(JSON.parse(mcpText));
    } catch {
      throw new SecretsError(`secrets-invalid: ${MCP_SECRETS_FILE} is not a JSON object of strings`);
    }
  }
  return { token, dataKey, accountToken: accountToken === "" ? undefined : accountToken, mcpSecrets, madeDataKey };
};

/**
 * The headless server's shell port: nothing to notify (`connected: false`, like the standalone
 * server), but the two secrets the desktop main would keep in the Keychain are kept in `dir`
 * (`keepsSecrets`), and each MCP secrets save is answered with `mcp-secrets-kept`.
 */
export const makeHeadlessShellPort = (dir: string, log: (line: string) => void = (line) => console.error(`[server] ${line}`)): ShellPortShape => {
  const listeners = new Set<(message: SHELL_TO_SERVER) => void>();
  const answer = (message: SHELL_TO_SERVER) => {
    for (const listener of [...listeners]) listener(message);
  };
  const keep = (write: () => void, tag: string): boolean => {
    try {
      write();
      return true;
    } catch {
      log(`secrets: ${tag} could not be saved`);
      return false;
    }
  };
  return {
    connected: false,
    keepsSecrets: true,
    post: (message: SERVER_TO_SHELL) => {
      if (message.type === "account-token") {
        const token = message.refreshToken;
        keep(() => (token === null ? removeSecret(dir, ACCOUNT_TOKEN_FILE) : writeSecret(dir, ACCOUNT_TOKEN_FILE, token)), "account token");
        return;
      }
      if (message.type === "mcp-secrets") {
        const kept = keep(() => writeSecret(dir, MCP_SECRETS_FILE, JSON.stringify(message.values)), "MCP secrets");
        // After the caller's own bookkeeping, as the desktop's answer arrives later too.
        queueMicrotask(() => answer({ type: "mcp-secrets-kept", kept }));
      }
      // Notifications, keep-awake and the browser pane have no desktop here: dropped.
    },
    messages: Stream.callback<SHELL_TO_SERVER>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (message: SHELL_TO_SERVER) => void Queue.offerUnsafe(queue, message);
          listeners.add(listener);
          return listener;
        }),
        (listener) => Effect.sync(() => void listeners.delete(listener)),
      ),
    ),
  };
};

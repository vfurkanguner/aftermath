import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DATA_KEY_BYTES, KEYCHAIN_DIR, McpSecrets, type SERVER_CONFIG } from "@aftermath/contracts";
import { Schema } from "effect";
import { app, safeStorage } from "electron";
import { e2eHidden } from "./window.js";

/*
 * Secrets at rest (remote-access spec): the main holds the 32-byte data key the server seals with
 * and the Worker refresh token of the account signed in here (spec 2026-12-11; sign-in credentials
 * themselves are never in the app). Both live only as Keychain-encrypted ciphertext under
 * `<dataDir>/keychain/` (Electron `safeStorage`: the key that opens them sits in the login
 * Keychain); the plain values exist in this process's memory and in the server's config message,
 * never on disk or in a log line.
 *
 * Tests never reach the real Keychain. `AFTERMATH_TEST_KEYCHAIN=<dir>` (unpackaged builds only)
 * swaps `safeStorage` for a file-backed stand-in whose key file lives in that dir; a hidden E2E
 * launch that names no dir gets one inside `keychain/`, so no test run of any phase touches the
 * owner's Keychain. The packaged probe gets its stand-in from the harness's `hide-window.cjs`.
 */

const STAND_IN_ENV = "AFTERMATH_TEST_KEYCHAIN";
/**
 * A hidden E2E launch without `AFTERMATH_TEST_KEYCHAIN`: the stand-in's dir, inside `keychain/`
 * (which the server already skips). Test-only, so its key may sit beside the ciphertexts it opens.
 */
const HIDDEN_STAND_IN_DIR = "test-stand-in";
/** In the stand-in dir: while this file exists, the stand-in refuses every call (a Keychain Deny). */
const STAND_IN_REFUSE_FILE = "refuse";
/** In the stand-in dir: the next call is refused and the file removed (a transient Keychain failure). */
const STAND_IN_REFUSE_ONCE_FILE = "refuse-once";
/** The boot-failure code when the Keychain cannot be used; the data key is left untouched. */
export const KEYCHAIN_UNAVAILABLE = "keychain-unavailable";
const KEYCHAIN_UNAVAILABLE_MESSAGE = `${KEYCHAIN_UNAVAILABLE}: the macOS Keychain did not let Aftermath read or create its data key. Nothing was changed; allow access and open Aftermath again.`;
/** The boot-failure code when the data key file exists but cannot be read (an I/O error). */
export const KEYCHAIN_READ_FAILED = "keychain-read-failed";
const KEYCHAIN_READ_FAILED_MESSAGE = `${KEYCHAIN_READ_FAILED}: Aftermath could not read its data key file. Nothing was changed; check the folder's permissions and open Aftermath again.`;
/** The throwaway value's length in the Keychain round-trip check. */
const PROBE_BYTES = 16;
export const DATA_KEY_FILE = "data-key.bin";
/** The Worker refresh token of the account signed in here (spec 2026-12-11), as `{ refreshToken }`. */
export const ACCOUNT_TOKEN_FILE = "account-token.bin";
/**
 * Provider credentials earlier builds kept (Google client, Sign in with Apple, the email sender):
 * no longer used by anything (spec 2026-12-11), removed at launch so no secret lingers.
 */
export const RETIRED_FILES = ["google-client.bin", "apple-client.bin", "email-sender.bin"] as const;
/** MCP servers (Settings, per project): the managed servers' secret values, one Keychain-encrypted JSON map. */
export const MCP_SECRETS_FILE = "mcp-secrets.bin";
/** The stand-in's own AES key, in the stand-in dir (a named dir keeps it out of the data dir; the hidden fallback does not). */
const STAND_IN_KEY_FILE = "stand-in.key";
const STAND_IN_CIPHER = "aes-256-gcm";
const STAND_IN_KEY_BYTES = 32;
const STAND_IN_IV_BYTES = 12;
const STAND_IN_TAG_BYTES = 16;
/** A data key that no longer opens is kept beside the new one under this suffix, never deleted. */
const UNREADABLE_SUFFIX = ".unreadable-";
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const TMP_SUFFIX = ".tmp";
const DATA_KEY_ENCODING = "base64";

interface Cipher {
  readonly encrypt: (plain: string) => Buffer;
  readonly decrypt: (sealed: Buffer) => string;
}

/** Chromium's mark on what a Linux keyring sealed; `v10` is what it seals without one. */
const KEYRING_MARK = "v11";
/**
 * Linux with no keyring running (a bare window manager, a server): Electron seals only once told it
 * may do so under its fixed key, so the files are as private as their 0600 mode. Said once in the log.
 */
let withoutKeyring: boolean | undefined;
const hasNoKeyring = (): boolean => {
  if (process.platform !== "linux") return false;
  if (withoutKeyring === undefined) {
    withoutKeyring = safeStorage.getSelectedStorageBackend() === "basic_text";
    if (withoutKeyring) {
      safeStorage.setUsePlainTextEncryption(true);
      console.error("[desktop] keychain: no system keyring; secrets are protected by their files' permissions only");
    }
  }
  return withoutKeyring;
};

/** Electron's `safeStorage`, looked up at call time. */
const keychainCipher: Cipher = {
  encrypt: (plain) => {
    hasNoKeyring();
    if (!safeStorage.isEncryptionAvailable()) throw new Error("keychain: encryption is not available");
    return safeStorage.encryptString(plain);
  },
  decrypt: (sealed) => {
    // Sealed by a keyring that is not running now: it comes back with it, so it is never given up.
    if (hasNoKeyring() && sealed.subarray(0, KEYRING_MARK.length).toString("latin1") === KEYRING_MARK) throw new KeychainUnavailableError();
    return safeStorage.decryptString(sealed);
  },
};

const writePrivate = (file: string, bytes: Buffer): void => {
  const tmp = `${file}${TMP_SUFFIX}`;
  writeFileSync(tmp, bytes, { mode: FILE_MODE });
  renameSync(tmp, file);
};

const ensureDir = (dir: string): void => {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  try {
    chmodSync(dir, DIR_MODE);
  } catch {
    // Best effort: a folder the owner cannot chmod still works.
  }
};

/**
 * The test stand-in: AES-256-GCM under a key file in `dir`, made once. Layout: iv | tag | ciphertext.
 * A `refuse` file in `dir` makes every call throw, as the real Keychain does on Deny or when locked;
 * a `refuse-once` file makes only the next call throw (and is removed), a transient failure.
 */
const standInCipher = (dir: string): Cipher => {
  const keyOf = (): Buffer => {
    ensureDir(dir);
    if (existsSync(path.join(dir, STAND_IN_REFUSE_FILE))) throw new Error("keychain stand-in: access refused");
    const once = path.join(dir, STAND_IN_REFUSE_ONCE_FILE);
    if (existsSync(once)) {
      rmSync(once, { force: true });
      throw new Error("keychain stand-in: access refused once");
    }
    const file = path.join(dir, STAND_IN_KEY_FILE);
    if (!existsSync(file)) writePrivate(file, randomBytes(STAND_IN_KEY_BYTES));
    const key = readFileSync(file);
    if (key.length !== STAND_IN_KEY_BYTES) throw new Error("keychain stand-in: bad key file");
    return key;
  };
  return {
    encrypt: (plain) => {
      const iv = randomBytes(STAND_IN_IV_BYTES);
      const cipher = createCipheriv(STAND_IN_CIPHER, keyOf(), iv);
      const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ct]);
    },
    decrypt: (sealed) => {
      const iv = sealed.subarray(0, STAND_IN_IV_BYTES);
      const tag = sealed.subarray(STAND_IN_IV_BYTES, STAND_IN_IV_BYTES + STAND_IN_TAG_BYTES);
      const ct = sealed.subarray(STAND_IN_IV_BYTES + STAND_IN_TAG_BYTES);
      const decipher = createDecipheriv(STAND_IN_CIPHER, keyOf(), iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
    },
  };
};

/** Which cipher this launch uses: the stand-in for any unpackaged test launch, else the Keychain. */
const cipherFor = (dataDir: string): Cipher => {
  if (app.isPackaged) return keychainCipher;
  const named = process.env[STAND_IN_ENV];
  if (named !== undefined && named !== "") return standInCipher(path.resolve(named));
  if (e2eHidden()) return standInCipher(path.join(dataDir, KEYCHAIN_DIR, HIDDEN_STAND_IN_DIR));
  return keychainCipher;
};

/**
 * The Keychain could not be used this launch (Deny, locked, not reachable) to read or to create the
 * data key. Its message starts with the code, like the server's `data-dir-*:` refusals, and never
 * names a value or a path.
 */
export class KeychainUnavailableError extends Error {
  readonly code = KEYCHAIN_UNAVAILABLE;
  constructor() {
    super(KEYCHAIN_UNAVAILABLE_MESSAGE);
    this.name = "KeychainUnavailableError";
  }
}

/** The data key file exists but could not be read (an I/O error: EACCES, EIO, EMFILE). Names no path. */
export class KeychainReadError extends Error {
  readonly code = KEYCHAIN_READ_FAILED;
  constructor() {
    super(KEYCHAIN_READ_FAILED_MESSAGE);
    this.name = "KeychainReadError";
  }
}

interface KeychainState {
  readonly dir: string;
  readonly cipher: Cipher;
  dataKey?: Buffer;
  /**
   * `undefined`: not read yet, or the last read hit a Keychain that did not work (tried again next
   * time). `null`: none saved, or a file a working Keychain cannot open (kept, logged once).
   */
  accountToken?: AccountToken | null;
  /** Like `accountToken`: `undefined` until read (or after a Keychain that did not work). */
  mcpSecrets?: McpSecrets;
  /**
   * Values in the file that the running server was never told (its launch read hit a Keychain that
   * did not work, so it started with none): kept under every write until a server starts with them.
   */
  mcpSecretsUnseen?: McpSecrets;
}

let state: KeychainState | undefined;

const current = (): KeychainState => {
  if (state === undefined) throw new Error("keychain: initKeychain was not called");
  return state;
};

/** Binds the module to the launch's data dir. Call once, before the server starts. */
export const initKeychain = (dataDir: string): void => {
  state = { dir: path.join(dataDir, KEYCHAIN_DIR), cipher: cipherFor(dataDir) };
  for (const retired of RETIRED_FILES) {
    try {
      rmSync(path.join(state.dir, retired), { force: true });
    } catch {
      // Best effort: a file that cannot be removed now is tried again next launch.
    }
  }
};

/** Whether the cipher works right now: a throwaway value survives an encrypt-then-decrypt round trip. */
const cipherWorks = (cipher: Cipher): boolean => {
  const probe = randomBytes(PROBE_BYTES).toString(DATA_KEY_ENCODING);
  try {
    return cipher.decrypt(cipher.encrypt(probe)) === probe;
  } catch {
    return false;
  }
};

/** A fresh key and its Keychain ciphertext; nothing is written. A refusing Keychain throws the typed error. */
const sealNewKey = (s: KeychainState): { key: Buffer; sealed: Buffer } => {
  const key = randomBytes(DATA_KEY_BYTES);
  try {
    return { key, sealed: s.cipher.encrypt(key.toString(DATA_KEY_ENCODING)) };
  } catch {
    throw new KeychainUnavailableError();
  }
};

/** The data key inside `sealed`, or `undefined` when it does not open (or opens to the wrong length). */
const openDataKey = (s: KeychainState, sealed: Buffer): Buffer | undefined => {
  try {
    const opened = Buffer.from(s.cipher.decrypt(sealed), DATA_KEY_ENCODING);
    return opened.length === DATA_KEY_BYTES ? opened : undefined;
  } catch (cause) {
    if (cause instanceof KeychainUnavailableError) throw cause;
    return undefined;
  }
};

/**
 * The data key: made once (random, `DATA_KEY_BYTES`), Keychain-encrypted at
 * `<dataDir>/keychain/data-key.bin`, then read back on every launch. The key is given up only
 * when it is proven unreadable; every other failure stops the boot and leaves the file as it is:
 * - the file cannot be read (an I/O error): `KeychainReadError`;
 * - it does not open and the Keychain fails a round trip on a throwaway value (Deny, locked,
 *   unreachable): `KeychainUnavailableError`;
 * - it does not open, the round trip passes, and a second decrypt of the same bytes opens it (a
 *   transient failure): that key is used.
 * Proven unreadable means a working Keychain (round trip passed) failed to open the same bytes
 * twice: the file is corrupt, truncated, or sealed by another Keychain entry. Then a new key is
 * sealed first (a refusal throws before anything moves), the old file is kept aside under
 * `.unreadable-<ms>` (never deleted), and the new one is written; what the old key sealed reads
 * as signed out.
 */
export const dataKey = (): Buffer => {
  const s = current();
  if (s.dataKey !== undefined) return s.dataKey;
  ensureDir(s.dir);
  const file = path.join(s.dir, DATA_KEY_FILE);
  if (!existsSync(file)) {
    const fresh = sealNewKey(s);
    writePrivate(file, fresh.sealed);
    s.dataKey = fresh.key;
    return s.dataKey;
  }
  let sealed: Buffer;
  try {
    sealed = readFileSync(file);
  } catch {
    console.error(`[desktop] keychain: ${KEYCHAIN_READ_FAILED}; the data key is left as it is`);
    throw new KeychainReadError();
  }
  let key = openDataKey(s, sealed);
  if (key === undefined) {
    if (!cipherWorks(s.cipher)) {
      console.error(`[desktop] keychain: ${KEYCHAIN_UNAVAILABLE}; the data key is left as it is`);
      throw new KeychainUnavailableError();
    }
    key = openDataKey(s, sealed);
  }
  if (key === undefined) {
    const fresh = sealNewKey(s);
    console.error("[desktop] keychain: the data key does not open with a working Keychain; keeping it aside and making a new one");
    renameSync(file, `${file}${UNREADABLE_SUFFIX}${Date.now()}`);
    writePrivate(file, fresh.sealed);
    key = fresh.key;
  }
  s.dataKey = key;
  return s.dataKey;
};

/** The account token's file content. */
const AccountToken = Schema.Struct({ refreshToken: Schema.String });
type AccountToken = typeof AccountToken.Type;

/**
 * One Keychain-held item (`slot` in the state, `file` under `keychain/`): read once and kept; a file
 * a working Keychain cannot open is `null` and logged once by `label` (never its content); a
 * Keychain that does not work is tried again.
 */
const sealedItem = <T extends object>(slot: "accountToken", file: string, is: (u: unknown) => u is T, label: string) => ({
  read: (): T | null => {
    const s = current();
    const held = s[slot] as T | null | undefined;
    if (held !== undefined) return held;
    const where = path.join(s.dir, file);
    if (!existsSync(where)) {
      (s[slot] as T | null) = null;
      return null;
    }
    let sealed: Buffer;
    try {
      sealed = readFileSync(where);
    } catch {
      console.error(`[desktop] keychain: ${label} could not be read`);
      return null;
    }
    let unavailable = false;
    try {
      const parsed: unknown = JSON.parse(s.cipher.decrypt(sealed));
      if (is(parsed)) {
        (s[slot] as T | null) = { ...parsed };
        return s[slot] as T;
      }
    } catch (cause) {
      // Judged below without the content.
      unavailable = cause instanceof KeychainUnavailableError;
    }
    if (unavailable || !cipherWorks(s.cipher)) {
      console.error(`[desktop] keychain: ${KEYCHAIN_UNAVAILABLE}; ${label} is not read this time`);
      return null;
    }
    console.error(`[desktop] keychain: ${label} does not open`);
    (s[slot] as T | null) = null;
    return null;
  },
  write: (v: T | null): void => {
    const s = current();
    ensureDir(s.dir);
    const where = path.join(s.dir, file);
    if (v === null) {
      rmSync(where, { force: true });
      (s[slot] as T | null) = null;
      return;
    }
    writePrivate(where, s.cipher.encrypt(JSON.stringify(v)));
    (s[slot] as T | null) = { ...v };
  },
});

const accountItem = sealedItem("accountToken", ACCOUNT_TOKEN_FILE, Schema.is(AccountToken), "the account token");
/** The Worker refresh token, or `null` (none, or a file that does not open). */
export const readAccountToken = (): string | null => accountItem.read()?.refreshToken ?? null;
/**
 * Saves (encrypted) or, with `null`, removes the Worker refresh token (the server's `account-token`
 * message: a sign-in, a rotation, a sign-out). A Keychain that refuses is logged, never thrown: the
 * server still holds the token for this run.
 */
export const writeAccountToken = (refreshToken: string | null): void => {
  try {
    accountItem.write(refreshToken === null || refreshToken === "" ? null : { refreshToken });
  } catch {
    console.error("[desktop] keychain: the account token could not be saved");
  }
};

const isMcpSecrets = Schema.is(McpSecrets);

/**
 * The secrets file's content: the map, `"unreadable"` when a working Keychain cannot open it (kept
 * on disk, logged once without its content), or `"unavailable"` when the Keychain does not work now.
 */
const openMcpSecrets = (s: KeychainState, file: string): McpSecrets | "unreadable" | "unavailable" => {
  try {
    const parsed: unknown = JSON.parse(s.cipher.decrypt(readFileSync(file)));
    if (isMcpSecrets(parsed)) return { ...parsed };
  } catch (cause) {
    if (cause instanceof KeychainUnavailableError) return "unavailable";
    // Judged below without the content.
  }
  return cipherWorks(s.cipher) ? "unreadable" : "unavailable";
};

/**
 * The managed MCP servers' secret values (Settings › MCP servers), or `{}`: none saved, or a file
 * that does not open (kept on disk, logged once without its content). Read once, then kept. A
 * Keychain that does not work is not cached: `{}` this time, tried again next time.
 */
export const readMcpSecrets = (): McpSecrets => {
  const s = current();
  if (s.mcpSecrets !== undefined) return s.mcpSecrets;
  const file = path.join(s.dir, MCP_SECRETS_FILE);
  if (!existsSync(file)) {
    s.mcpSecrets = {};
    return s.mcpSecrets;
  }
  const opened = openMcpSecrets(s, file);
  if (opened === "unavailable") {
    console.error(`[desktop] keychain: ${KEYCHAIN_UNAVAILABLE}; the MCP secrets are not read this time`);
    return {};
  }
  if (opened === "unreadable") console.error("[desktop] keychain: the MCP secrets do not open");
  s.mcpSecrets = opened === "unreadable" ? {} : opened;
  return s.mcpSecrets;
};

/**
 * Replaces the managed MCP servers' secrets (the server sends them whole); an empty map removes the
 * file. A server that started without the file's values (the Keychain did not work at its launch)
 * sends only what it knows: the file is read first and its other values kept, and while the
 * Keychain still does not work nothing is written, so no stored value is ever lost to that state.
 * Returns whether they were saved: the main tells the server (`mcp-secrets-kept`), so a save the
 * Keychain refused shows in Settings instead of being lost silently at the next start.
 */
export const writeMcpSecrets = (values: McpSecrets): boolean => {
  const s = current();
  ensureDir(s.dir);
  const file = path.join(s.dir, MCP_SECRETS_FILE);
  if (s.mcpSecrets === undefined && existsSync(file)) {
    const opened = openMcpSecrets(s, file);
    if (opened === "unavailable") {
      console.error(`[desktop] keychain: ${KEYCHAIN_UNAVAILABLE}; the MCP secrets are not saved, the file is left as it is`);
      return false;
    }
    s.mcpSecretsUnseen = opened === "unreadable" ? {} : opened;
  }
  // A value the server sends is its own from now on (a later removal of it must stick).
  if (s.mcpSecretsUnseen !== undefined) {
    s.mcpSecretsUnseen = Object.fromEntries(Object.entries(s.mcpSecretsUnseen).filter(([k]) => !Object.hasOwn(values, k)));
  }
  const next = { ...s.mcpSecretsUnseen, ...values };
  try {
    if (Object.keys(next).length === 0) rmSync(file, { force: true });
    else writePrivate(file, s.cipher.encrypt(JSON.stringify(next)));
    s.mcpSecrets = next;
    return true;
  } catch {
    // The server still holds them for this run; they are lost at the next start.
    console.error("[desktop] keychain: the MCP secrets could not be saved");
    return false;
  }
};

/** What every server child is told at start: the data key and, when saved, the account token and the MCP secrets. */
export const launchSecrets = (): Pick<SERVER_CONFIG, "dataKey" | "accountToken" | "mcpSecrets"> => {
  const accountToken = readAccountToken();
  const mcpSecrets = readMcpSecrets();
  // A server told the whole map knows every value: nothing is unseen any more.
  if (current().mcpSecrets !== undefined) current().mcpSecretsUnseen = undefined;
  return {
    dataKey: dataKey().toString(DATA_KEY_ENCODING),
    ...(accountToken === null ? {} : { accountToken }),
    ...(Object.keys(mcpSecrets).length === 0 ? {} : { mcpSecrets }),
  };
};

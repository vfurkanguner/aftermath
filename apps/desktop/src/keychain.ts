import { createCipheriv, createDecipheriv, createPrivateKey, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  AppleClient,
  checkAppleClient,
  checkEmailSender,
  DATA_KEY_BYTES,
  EmailSender,
  GOOGLE_CLIENT_FIELD_MAX,
  GoogleClient,
  KEYCHAIN_DIR,
  McpSecrets,
  type SERVER_CONFIG,
  type SHELL_TO_SERVER,
} from "@aftermath/contracts";
import { Schema } from "effect";
import { app, type BrowserWindow, type IpcMainInvokeEvent, safeStorage } from "electron";
import {
  APPLE_CLIENT_CONFIGURED_CHANNEL,
  EMAIL_SENDER_CONFIGURED_CHANNEL,
  GOOGLE_CLIENT_CONFIGURED_CHANNEL,
  SET_APPLE_CLIENT_CHANNEL,
  SET_EMAIL_SENDER_CHANNEL,
  SET_GOOGLE_CLIENT_CHANNEL,
} from "./ipc.js";
import { e2eHidden, isAppPage } from "./window.js";

/*
 * Secrets at rest (remote-access spec): the main holds the 32-byte data key the server seals with
 * and the owner's Google OAuth client. Both live only as Keychain-encrypted ciphertext under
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
export const GOOGLE_CLIENT_FILE = "google-client.bin";
/** Sign in with Apple's client, `.p8` key included (amendment 2026-12-10). */
export const APPLE_CLIENT_FILE = "apple-client.bin";
/** The magic links' Cloudflare sender, API token included (amendment 2026-12-10). */
export const EMAIL_SENDER_FILE = "email-sender.bin";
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

/** Electron's `safeStorage`, looked up at call time. */
const keychainCipher: Cipher = {
  encrypt: (plain) => {
    if (!safeStorage.isEncryptionAvailable()) throw new Error("keychain: encryption is not available");
    return safeStorage.encryptString(plain);
  },
  decrypt: (sealed) => safeStorage.decryptString(sealed),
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
  googleClient?: GoogleClient | null;
  /** Like `googleClient`: `undefined` until read (or after a Keychain that did not work). */
  mcpSecrets?: McpSecrets;
  /** Like `googleClient` (amendment 2026-12-10). */
  appleClient?: AppleClient | null;
  emailSender?: EmailSender | null;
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
  } catch {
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

const isGoogleClient = Schema.is(GoogleClient);

/**
 * The saved Google OAuth client, or `null` (none saved, or the file does not open). Read from the
 * Keychain once and then kept in memory, so asking again (Settings opening) decrypts nothing. A
 * file a working Keychain cannot open (corrupt, schema-invalid) is kept as `null` and logged once;
 * only a read error or a Keychain that fails its round trip is left uncached and tried again.
 */
export const readGoogleClient = (): GoogleClient | null => {
  const s = current();
  if (s.googleClient !== undefined) return s.googleClient;
  const file = path.join(s.dir, GOOGLE_CLIENT_FILE);
  if (!existsSync(file)) {
    s.googleClient = null;
    return null;
  }
  let sealed: Buffer;
  try {
    sealed = readFileSync(file);
  } catch {
    console.error("[desktop] keychain: the Google client could not be read");
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(s.cipher.decrypt(sealed));
    if (isGoogleClient(parsed)) {
      s.googleClient = { clientId: parsed.clientId, clientSecret: parsed.clientSecret };
      return s.googleClient;
    }
  } catch {
    // Judged below without the content.
  }
  if (!cipherWorks(s.cipher)) {
    console.error(`[desktop] keychain: ${KEYCHAIN_UNAVAILABLE}; the Google client is not read this time`);
    return null;
  }
  console.error("[desktop] keychain: the Google client does not open");
  s.googleClient = null;
  return null;
};

/** Saves (encrypted) or, with `null`, removes the Google OAuth client. */
export const writeGoogleClient = (v: GoogleClient | null): void => {
  const s = current();
  ensureDir(s.dir);
  const file = path.join(s.dir, GOOGLE_CLIENT_FILE);
  if (v === null) {
    rmSync(file, { force: true });
    s.googleClient = null;
    return;
  }
  const next = { clientId: v.clientId, clientSecret: v.clientSecret };
  writePrivate(file, s.cipher.encrypt(JSON.stringify(next)));
  s.googleClient = next;
};

/**
 * One Keychain-held settings item (`slot` in the state, `file` under `keychain/`), read and written
 * the way the Google client is: read once and kept; a file a working Keychain cannot open is `null`
 * and logged once by `label` (never its content); a Keychain that does not work is tried again.
 */
const sealedItem = <T extends object>(slot: "appleClient" | "emailSender", file: string, is: (u: unknown) => u is T, label: string) => ({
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
    try {
      const parsed: unknown = JSON.parse(s.cipher.decrypt(sealed));
      if (is(parsed)) {
        (s[slot] as T | null) = { ...parsed };
        return s[slot] as T;
      }
    } catch {
      // Judged below without the content.
    }
    if (!cipherWorks(s.cipher)) {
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

const appleItem = sealedItem("appleClient", APPLE_CLIENT_FILE, Schema.is(AppleClient), "the Apple client");
const emailItem = sealedItem("emailSender", EMAIL_SENDER_FILE, Schema.is(EmailSender), "the email sender");
export const readAppleClient = appleItem.read;
export const writeAppleClient = appleItem.write;
export const readEmailSender = emailItem.read;
export const writeEmailSender = emailItem.write;

const isMcpSecrets = Schema.is(McpSecrets);

/**
 * The secrets file's content: the map, `"unreadable"` when a working Keychain cannot open it (kept
 * on disk, logged once without its content), or `"unavailable"` when the Keychain does not work now.
 */
const openMcpSecrets = (s: KeychainState, file: string): McpSecrets | "unreadable" | "unavailable" => {
  try {
    const parsed: unknown = JSON.parse(s.cipher.decrypt(readFileSync(file)));
    if (isMcpSecrets(parsed)) return { ...parsed };
  } catch {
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

/** What every server child is told at start: the data key and, when saved, the Google client and the MCP secrets. */
export const launchSecrets = (): Pick<SERVER_CONFIG, "dataKey" | "googleClient" | "appleClient" | "emailSender" | "mcpSecrets"> => {
  const googleClient = readGoogleClient();
  const appleClient = readAppleClient();
  const emailSender = readEmailSender();
  const mcpSecrets = readMcpSecrets();
  // A server told the whole map knows every value: nothing is unseen any more.
  if (current().mcpSecrets !== undefined) current().mcpSecretsUnseen = undefined;
  return {
    dataKey: dataKey().toString(DATA_KEY_ENCODING),
    ...(googleClient === null ? {} : { googleClient }),
    ...(appleClient === null ? {} : { appleClient }),
    ...(emailSender === null ? {} : { emailSender }),
    ...(Object.keys(mcpSecrets).length === 0 ? {} : { mcpSecrets }),
  };
};

/** A saved field: trimmed, non-empty, at most `GOOGLE_CLIENT_FIELD_MAX` characters. */
const field = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  return value.length > 0 && value.length <= GOOGLE_CLIENT_FIELD_MAX ? value : null;
};

/** The renderer's Settings → Sign-in input, or `undefined` when malformed. `null` clears. */
const decodeInput = (raw: unknown): GoogleClient | null | undefined => {
  if (raw === null) return null;
  if (typeof raw !== "object") return undefined;
  const { clientId, clientSecret } = raw as Record<string, unknown>;
  const id = field(clientId);
  const secret = field(clientSecret);
  return id === null || secret === null ? undefined : { clientId: id, clientSecret: secret };
};

/** The renderer's Apple form, checked again here (and the key must import as P-256), or `undefined`. `null` clears. */
const decodeApple = (raw: unknown): AppleClient | null | undefined => {
  if (raw === null) return null;
  if (typeof raw !== "object") return undefined;
  const { value, errors } = checkAppleClient(raw as Record<string, unknown>);
  if (Object.keys(errors).length > 0) return undefined;
  try {
    const key = createPrivateKey({ key: value.privateKey, format: "pem" });
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return undefined;
  } catch {
    return undefined;
  }
  return value;
};

/** The renderer's email form, checked again here, or `undefined`. `null` clears. */
const decodeEmail = (raw: unknown): EmailSender | null | undefined => {
  if (raw === null) return null;
  if (typeof raw !== "object") return undefined;
  const { value, errors } = checkEmailSender(raw as Record<string, unknown>);
  return Object.keys(errors).length > 0 ? undefined : value;
};

/** Only the window's own main frame, showing the app's page, may reach the Keychain handlers. */
const fromAppPage = (event: IpcMainInvokeEvent): boolean => {
  const frame = event.senderFrame;
  return frame !== null && frame.parent === null && isAppPage(frame.url);
};

/**
 * Settings → Sign-in over IPC for `win`: save or clear the Google client (Keychain first, then the
 * server through `post`), and say whether one is saved. Errors never carry the input.
 */
export const installSecretsIpc = (win: BrowserWindow, post: (m: SHELL_TO_SERVER) => void): void => {
  win.webContents.ipc.handle(SET_GOOGLE_CLIENT_CHANNEL, (event, raw: unknown): void => {
    if (!fromAppPage(event)) throw new Error("refused");
    const next = decodeInput(raw);
    if (next === undefined) throw new Error("invalid Google client");
    writeGoogleClient(next);
    post(next === null ? { type: "google-client-cleared" } : { type: "google-client", ...next });
  });
  win.webContents.ipc.handle(GOOGLE_CLIENT_CONFIGURED_CHANNEL, (event): boolean => {
    if (!fromAppPage(event)) return false;
    return readGoogleClient() !== null;
  });
  // Amendment 2026-12-10: Sign in with Apple's client and the magic links' sender, the same way.
  win.webContents.ipc.handle(SET_APPLE_CLIENT_CHANNEL, (event, raw: unknown): void => {
    if (!fromAppPage(event)) throw new Error("refused");
    const next = decodeApple(raw);
    if (next === undefined) throw new Error("invalid Apple client");
    writeAppleClient(next);
    post(next === null ? { type: "apple-client-cleared" } : { type: "apple-client", client: next });
  });
  win.webContents.ipc.handle(APPLE_CLIENT_CONFIGURED_CHANNEL, (event): boolean => fromAppPage(event) && readAppleClient() !== null);
  win.webContents.ipc.handle(SET_EMAIL_SENDER_CHANNEL, (event, raw: unknown): void => {
    if (!fromAppPage(event)) throw new Error("refused");
    const next = decodeEmail(raw);
    if (next === undefined) throw new Error("invalid email sender");
    writeEmailSender(next);
    post(next === null ? { type: "email-sender-cleared" } : { type: "email-sender", sender: next });
  });
  win.webContents.ipc.handle(EMAIL_SENDER_CONFIGURED_CHANNEL, (event): boolean => fromAppPage(event) && readEmailSender() !== null);
};

import { isAccountStrippedEnvKey } from "@aftermath/agent-claude";
import {
  ENV_MAX_ENTRIES,
  ENV_NAME_PATTERN,
  ENV_VALUE_MAX_CHARS,
  RESERVED_ENV_NAMES,
  RESERVED_ENV_PREFIX,
  RUNTIME_ENV_PREFIX,
  RUNTIME_TOOL_PATTERN,
  RUNTIME_VERSION_PATTERN,
  SETUP_SCRIPT_MAX_CHARS,
} from "@aftermath/contracts";

/*
 * Project environments, the pure part: which names and values a project may set, the runtimes'
 * env, and masking secret values out of a setup run's output.
 *
 * Names: `ENV_NAME_PATTERN`; never `PATH`, `HOME`, `USER`, `SHELL` or `AFTERMATH_*`; never a
 * credential or routing name the Claude child is stripped of (agent-claude's
 * `isAccountStrippedEnvKey`: `CLAUDE_*`, `ANTHROPIC_*`, `AWS_*`, `GOOGLE_*`, `NODE_*`, trust-store
 * overrides…), because the adapter refuses to spawn a child that holds one. The one exception is
 * `ANTHROPIC_API_KEY`: BYOK is the cloud's credential route, and the adapter allows that key.
 */

/** The one stripped name a project may set (BYOK). */
export const BYOK_ENV_NAME = "ANTHROPIC_API_KEY";

/** Why a variable name is refused, or `null` when a project may set it. */
export const envNameProblem = (name: string): string | null => {
  if (!ENV_NAME_PATTERN.test(name)) return "not a valid variable name";
  if (RESERVED_ENV_NAMES.includes(name)) return "reserved by the shell";
  if (name.startsWith(RESERVED_ENV_PREFIX)) return "reserved by Aftermath";
  if (name !== BYOK_ENV_NAME && isAccountStrippedEnvKey(name)) return "a credential or routing variable agents never get";
  return null;
};

/**
 * Why a plain variable's name is refused: every `envNameProblem`, and the BYOK key too. A key is
 * a secret: plain vars reach a remote grantee's turns, and the owner's key must never.
 */
export const varNameProblem = (name: string): string | null =>
  name === BYOK_ENV_NAME ? "an API key is a secret: set it as a secret, not a variable" : envNameProblem(name);

/** Why a value is refused, or `null`. */
export const envValueProblem = (value: string): string | null => {
  if (value.length > ENV_VALUE_MAX_CHARS) return "too long";
  if (value.includes("\0")) return "holds a NUL character";
  return null;
};

export const runtimeProblem = (tool: string, version: string): string | null => {
  if (!RUNTIME_TOOL_PATTERN.test(tool)) return "not a valid tool name";
  if (!RUNTIME_VERSION_PATTERN.test(version)) return "not a valid version";
  return null;
};

export const setupScriptProblem = (script: string): string | null =>
  script.length > SETUP_SCRIPT_MAX_CHARS ? "too long" : script.includes("\0") ? "holds a NUL character" : null;

/** The first refused field of a change, as `{ detail }` (a field or a name, never a value). */
export interface ChangeProblem {
  readonly detail: string;
}

export interface EnvironmentChange {
  readonly setupScript?: string;
  readonly runtimes?: Readonly<Record<string, string>>;
  readonly vars?: Readonly<Record<string, string>>;
  readonly secrets?: Readonly<Record<string, string | null>>;
}

/**
 * Checks a change against the stored state it applies to: every name and value, no name both a
 * var and a secret, and at most `ENV_MAX_ENTRIES` of each kind. `secretNames`: the secret names
 * after the change.
 */
export const changeProblem = (
  change: EnvironmentChange,
  after: { readonly vars: Readonly<Record<string, string>>; readonly secretNames: ReadonlyArray<string> },
): ChangeProblem | null => {
  if (change.setupScript !== undefined && setupScriptProblem(change.setupScript) !== null) return { detail: "setupScript" };
  if (change.runtimes !== undefined) {
    if (Object.keys(change.runtimes).length > ENV_MAX_ENTRIES) return { detail: "runtimes" };
    for (const [tool, version] of Object.entries(change.runtimes)) {
      if (runtimeProblem(tool, version) !== null) return { detail: `runtimes.${safeLabel(tool)}` };
    }
  }
  if (change.vars !== undefined) {
    for (const [name, value] of Object.entries(change.vars)) {
      if (varNameProblem(name) !== null || envValueProblem(value) !== null) return { detail: `vars.${safeLabel(name)}` };
    }
  }
  if (change.secrets !== undefined) {
    for (const [name, value] of Object.entries(change.secrets)) {
      if (envNameProblem(name) !== null || (value !== null && envValueProblem(value) !== null)) {
        return { detail: `secrets.${safeLabel(name)}` };
      }
    }
  }
  if (Object.keys(after.vars).length > ENV_MAX_ENTRIES) return { detail: "vars" };
  if (after.secretNames.length > ENV_MAX_ENTRIES) return { detail: "secrets" };
  const both = after.secretNames.find((name) => Object.hasOwn(after.vars, name));
  if (both !== undefined) return { detail: `secrets.${both}` };
  return null;
};

/**
 * AFT-610: a name's word that marks it a secret (`STRIPE_API_KEY`, `GITHUB_TOKEN`, `DB_PASSWORD`,
 * `SENTRY_DSN`…), matched as a whole `_`-separated word, any case. Words that name config as often
 * as a secret (`AUTH_MODE`, `SESSION_TIMEOUT`, `CERT_PATH`) are not in it: they stay vars.
 */
const SECRET_NAME_WORD =
  /(^|_)(KEY|APIKEY|TOKEN|SECRET|SECRETS|PASSWORD|PASSWD|PASS|PWD|CREDENTIAL|CREDENTIALS|CREDS|DSN|COOKIE|SALT)(_|$)/i;
/** Names bundled into a client on purpose (`NEXT_PUBLIC_*`, `VITE_*`, `EXPO_PUBLIC_*`): public, never a secret. */
const PUBLIC_NAME_PREFIX = /^(NEXT_PUBLIC_|VITE_|EXPO_PUBLIC_|PUBLIC_|REACT_APP_PUBLIC_)/i;
/** A URL that carries a password (`postgres://user:pass@host`). */
const URL_WITH_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@/i;

/**
 * AFT-610: whether a project env entry stored as a plain var is a secret by its look: the
 * migration's default for entries set before vars and secrets were told apart by agents.
 */
export const looksSecret = (name: string, value: string): boolean =>
  !PUBLIC_NAME_PREFIX.test(name) && (SECRET_NAME_WORD.test(name) || URL_WITH_PASSWORD.test(value.trim()));

/** A name as it may appear in an error: a refused name could be anything, so it is cut and cleaned. */
const safeLabel = (name: string): string => name.replace(/[^A-Za-z0-9_.-]/g, "?").slice(0, 64);

/** `{ node: "22" }` → `{ AFTERMATH_RUNTIME_NODE: "22" }` (`-` becomes `_`). */
export const runtimeEnv = (runtimes: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(runtimes).map(([tool, version]) => [`${RUNTIME_ENV_PREFIX}${tool.toUpperCase().replace(/-/g, "_")}`, version]),
  );

/** Secret values shorter than this are not masked (masking `1` or `on` would garble the output). */
export const MASK_MIN_CHARS = 4;
export const MASK = "••••••";

/** An encoded copy shorter than this is not masked (a short base64 run matches by chance). */
const ENCODED_MIN_CHARS = 8;

/**
 * AFT-615: the forms a secret takes in output besides itself: URL-encoded (a DSN in a URL), and
 * base64 (standard and URL-safe) at each of the three byte offsets it can sit at inside a longer
 * encoded string (a basic-auth header is the base64 of `user:secret`). Of each base64 form, only
 * the characters the secret alone decides are kept, so the run is found wherever the secret sits.
 * A slice of a secret, or any other encoding, is still not masked.
 */
export const secretForms = (value: string): ReadonlyArray<string> => {
  const forms = new Set<string>([value]);
  const url = encodeURIComponent(value);
  if (url !== value) forms.add(url);
  const bytes = Buffer.from(value, "utf8");
  for (let offset = 0; offset < 3; offset++) {
    const n = offset + bytes.length;
    const b64 = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64");
    // Char i holds bits 6i..6i+5: the first ones mix in the padding bytes, the last ones the bytes after.
    const run = b64.slice(Math.ceil((offset * 8) / 6), Math.floor((n * 8) / 6));
    if (run.length < ENCODED_MIN_CHARS) continue;
    forms.add(run);
    forms.add(run.replace(/\+/g, "-").replace(/\//g, "_"));
  }
  return [...forms];
};

/**
 * `text` with every secret value of at least `MASK_MIN_CHARS`, and its encoded forms
 * (`secretForms`), replaced by `MASK` (longest first).
 */
export const maskSecrets = (text: string, values: ReadonlyArray<string>): string => {
  const masked = [...new Set(values.filter((v) => v.length >= MASK_MIN_CHARS).flatMap(secretForms))].sort(
    (a, b) => b.length - a.length,
  );
  let out = text;
  for (const value of masked) out = out.split(value).join(MASK);
  return out;
};

/**
 * AFT-610: `value` with every string in it (plain objects and arrays walked, other values kept)
 * masked by `maskSecrets`: a harness run's outcome (a check's tail, a suite's failures and
 * reasons) before it reaches a card's note, the board or a fix agent's prompt. No secrets: as is.
 */
export const maskSecretsDeep = <T>(value: T, secrets: ReadonlyArray<string>): T => {
  if (!secrets.some((s) => s.length >= MASK_MIN_CHARS)) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return maskSecrets(v, secrets);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    }
    return v;
  };
  return walk(value) as T;
};

/** The env a harness run gets (vars and secrets), and the secret values to mask out of its output. */
export interface ProjectRunEnv {
  readonly env: Readonly<Record<string, string>>;
  readonly secretValues: ReadonlyArray<string>;
}
export const NO_RUN_ENV: ProjectRunEnv = { env: {}, secretValues: [] };

/** The last `maxBytes` bytes of `text` as UTF-8 (a split character at the cut is dropped). */
export const tailBytes = (text: string, maxBytes: number): string => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let start = bytes.length - maxBytes;
  // Skip UTF-8 continuation bytes, so the tail starts on a character.
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString("utf8");
};

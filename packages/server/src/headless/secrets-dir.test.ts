import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SHELL_TO_SERVER } from "@aftermath/contracts";
import { Effect, Fiber, Stream } from "effect";
import { describe, expect, test } from "vite-plus/test";
import {
  ACCOUNT_TOKEN_FILE,
  DATA_KEY_FILE,
  loadHeadlessSecrets,
  makeHeadlessShellPort,
  MCP_SECRETS_FILE,
  readSecret,
  TOKEN_FILE,
  writeSecret,
} from "./secrets-dir.js";

/** Cloud 1: the Keychain's stand-in on a Linux host, a folder on the data volume. */

const TOKEN = "a".repeat(64);
const fresh = () => join(mkdtempSync(join(tmpdir(), "secrets-")), "secrets");
const modeOf = (path: string) => statSync(path).mode & 0o777;

describe("loadHeadlessSecrets", () => {
  test("refuses to start without an access token", () => {
    expect(() => loadHeadlessSecrets(fresh(), undefined)).toThrow(/^no-token:/);
    expect(() => loadHeadlessSecrets(fresh(), "")).toThrow(/^no-token:/);
  });

  test("refuses a short token", () => {
    expect(() => loadHeadlessSecrets(fresh(), "short")).toThrow(/^token-short:/);
  });

  test("first boot: makes the folder 0700 and a 32-byte data key 0600", () => {
    const dir = fresh();
    const secrets = loadHeadlessSecrets(dir, TOKEN);
    expect(modeOf(dir)).toBe(0o700);
    expect(modeOf(join(dir, DATA_KEY_FILE))).toBe(0o600);
    expect(Buffer.from(secrets.dataKey, "base64")).toHaveLength(32);
    expect(secrets.madeDataKey).toBe(true);
    // The next boot reads the same key.
    const again = loadHeadlessSecrets(dir, TOKEN);
    expect(again.dataKey).toBe(secrets.dataKey);
    expect(again.madeDataKey).toBe(false);
  });

  test("the token file is read when the env has none; the env wins", () => {
    const dir = fresh();
    mkdirSync(dir, { mode: 0o700 });
    writeSecret(dir, TOKEN_FILE, `${"b".repeat(40)}\n`);
    expect(loadHeadlessSecrets(dir, undefined).token).toBe("b".repeat(40));
    expect(loadHeadlessSecrets(dir, TOKEN).token).toBe(TOKEN);
  });

  test("reads the account token and the MCP secrets", () => {
    const dir = fresh();
    mkdirSync(dir, { mode: 0o700 });
    writeSecret(dir, ACCOUNT_TOKEN_FILE, "refresh");
    writeSecret(dir, MCP_SECRETS_FILE, JSON.stringify({ "s1/env/KEY": "v" }));
    const secrets = loadHeadlessSecrets(dir, TOKEN);
    expect(secrets.accountToken).toBe("refresh");
    expect(secrets.mcpSecrets).toEqual({ "s1/env/KEY": "v" });
  });

  test("refuses a folder or a file the group or others can read", () => {
    const dir = fresh();
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o755);
    expect(() => loadHeadlessSecrets(dir, TOKEN)).toThrow(/^secrets-permissions:/);
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, TOKEN_FILE), TOKEN, { mode: 0o644 });
    chmodSync(join(dir, TOKEN_FILE), 0o644);
    expect(() => loadHeadlessSecrets(dir, undefined)).toThrow(/^secrets-permissions:/);
  });

  test("refuses a symlinked secret", () => {
    const dir = fresh();
    mkdirSync(dir, { mode: 0o700 });
    const elsewhere = join(dir, "..", "elsewhere");
    writeFileSync(elsewhere, TOKEN, { mode: 0o600 });
    symlinkSync(elsewhere, join(dir, TOKEN_FILE));
    expect(() => loadHeadlessSecrets(dir, undefined)).toThrow(/^secrets-symlink:/);
  });

  test("refuses MCP secrets that are not an object of strings", () => {
    const dir = fresh();
    mkdirSync(dir, { mode: 0o700 });
    writeSecret(dir, MCP_SECRETS_FILE, "[1]");
    expect(() => loadHeadlessSecrets(dir, TOKEN)).toThrow(/^secrets-invalid:/);
  });

  test("an error never carries a secret value", () => {
    const dir = fresh();
    try {
      loadHeadlessSecrets(dir, "tooshort-secret");
    } catch (error) {
      expect(String(error)).not.toContain("tooshort-secret");
    }
  });
});

describe("makeHeadlessShellPort", () => {
  test("notifies nothing, but keeps the secrets", () => {
    const port = makeHeadlessShellPort(fresh());
    expect(port.connected).toBe(false);
    expect(port.keepsSecrets).toBe(true);
  });

  test("keeps the account token 0600, and removes it on sign out", () => {
    const dir = fresh();
    mkdirSync(dir, { mode: 0o700 });
    const port = makeHeadlessShellPort(dir, () => undefined);
    port.post({ type: "account-token", refreshToken: "r1" });
    expect(readSecret(dir, ACCOUNT_TOKEN_FILE)).toBe("r1");
    expect(modeOf(join(dir, ACCOUNT_TOKEN_FILE))).toBe(0o600);
    port.post({ type: "account-token", refreshToken: null });
    expect(readSecret(dir, ACCOUNT_TOKEN_FILE)).toBeUndefined();
  });

  test("keeps the MCP secrets and answers mcp-secrets-kept", async () => {
    const dir = fresh();
    mkdirSync(dir, { mode: 0o700 });
    const port = makeHeadlessShellPort(dir, () => undefined);
    const answer = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Stream.runHead(port.messages).pipe(Effect.forkChild);
        yield* Effect.sleep("10 millis");
        port.post({ type: "mcp-secrets", values: { "s/env/K": "v" } });
        return yield* Fiber.join(fiber);
      }),
    );
    expect(answer._tag === "Some" ? (answer.value as SHELL_TO_SERVER) : null).toEqual({ type: "mcp-secrets-kept", kept: true });
    expect(JSON.parse(readFileSync(join(dir, MCP_SECRETS_FILE), "utf8"))).toEqual({ "s/env/K": "v" });
    expect(modeOf(join(dir, MCP_SECRETS_FILE))).toBe(0o600);
  });

  test("a save that fails answers kept: false, never a value in the log", async () => {
    const logged: string[] = [];
    const port = makeHeadlessShellPort(join(fresh(), "missing", "deeper"), (line) => logged.push(line));
    const answer = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Stream.runHead(port.messages).pipe(Effect.forkChild);
        yield* Effect.sleep("10 millis");
        port.post({ type: "mcp-secrets", values: { "s/env/K": "secret-value" } });
        return yield* Fiber.join(fiber);
      }),
    );
    expect(answer._tag === "Some" ? answer.value : null).toEqual({ type: "mcp-secrets-kept", kept: false });
    expect(logged.join("\n")).not.toContain("secret-value");
  });
});

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { checkSettings, defaultSettings, loadSettings, saveSettings, serverEnvOf } from "./config.js";
import { prepareServe } from "./serve.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "aftermath-cli-serve-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const settingsAt = (dataDir: string) => ({ ...defaultSettings({}, root), dataDir });
const mode = (p: string) => statSync(p).mode & 0o777;

describe("aftermath serve: prepare", () => {
  it("makes the data dir, the secrets folder (0700) and a 64-hex token (0600) on the first run", () => {
    const dataDir = join(root, "data");
    const prepared = prepareServe(settingsAt(dataDir), {});
    expect(prepared.madeToken).toBe(true);
    expect(mode(dataDir)).toBe(0o700);
    expect(mode(join(dataDir, "secrets"))).toBe(0o700);
    const token = join(dataDir, "secrets", "token");
    expect(mode(token)).toBe(0o600);
    expect(readFileSync(token, "utf8")).toMatch(/^[0-9a-f]{64}$/);
    expect(prepared.env.AFTERMATH_DATA_DIR).toBe(dataDir);
    expect(prepared.env.AFTERMATH_PORT).toBe("4780");
    // A second run keeps it.
    expect(prepareServe(settingsAt(dataDir), {}).madeToken).toBe(false);
  });

  it("never hands an AFTERMATH_TOKEN from its own env to the server", () => {
    const prepared = prepareServe(settingsAt(join(root, "d")), { AFTERMATH_TOKEN: "x".repeat(40), AFTERMATH_DIRECT_PORT: "1" });
    expect(prepared.env.AFTERMATH_TOKEN).toBeUndefined();
    expect(prepared.env.AFTERMATH_DIRECT_PORT).toBeUndefined();
  });

  it("refuses a secrets folder others can read, as the entry does", () => {
    const dataDir = join(root, "loose");
    mkdirSync(join(dataDir, "secrets"), { recursive: true });
    chmodSync(join(dataDir, "secrets"), 0o755);
    expect(() => prepareServe(settingsAt(dataDir), {})).toThrow(/secrets-permissions/);
  });

  it("refuses a token file others can read and a short token", () => {
    const dataDir = join(root, "t");
    mkdirSync(join(dataDir, "secrets"), { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, "secrets", "token"), "short", { mode: 0o600 });
    expect(() => prepareServe(settingsAt(dataDir), {})).toThrow(/token-short/);
    chmodSync(join(dataDir, "secrets", "token"), 0o644);
    expect(() => prepareServe(settingsAt(dataDir), {})).toThrow(/secrets-permissions/);
  });

  it("refuses a direct endpoint whose TLS files are missing", () => {
    const base = settingsAt(join(root, "x"));
    expect(() => prepareServe({ ...base, direct: { port: 8443, public: "box.example.com", tlsCert: "/nope/cert.pem", tlsKey: "/nope/key.pem" } }, {})).toThrow();
  });
});

describe("aftermath settings", () => {
  it("refuses relative paths, bad ports and half a TLS pair", () => {
    const base = defaultSettings({}, root);
    expect(() => checkSettings({ ...base, dataDir: "rel" })).toThrow(/absolute/);
    expect(() => checkSettings({ ...base, port: 70000 })).toThrow(/port/);
    expect(() => checkSettings({ ...base, direct: { port: 1, public: "h", tlsCert: "/c" } })).toThrow(/go together/);
    expect(() => checkSettings({ ...base, direct: { port: 1, public: "h; rm -rf /" } })).toThrow(/host/);
  });

  it("saves 0600 in a 0700 folder and loads it back", () => {
    const env = { XDG_CONFIG_HOME: join(root, "cfg") };
    const s = { ...defaultSettings(env, root), port: 4999 };
    const path = saveSettings(env, s, root);
    expect(mode(path)).toBe(0o600);
    expect(mode(join(root, "cfg", "aftermath"))).toBe(0o700);
    expect(loadSettings(env, root)).toEqual({ settings: s, saved: true, path });
  });

  it("maps the direct endpoint to the entry's variables", () => {
    const env = serverEnvOf({ ...defaultSettings({}, root), authUrl: "https://auth.example.com", direct: { port: 8443, public: "box:443", trustProxy: true } }, {});
    expect(env).toMatchObject({ AFTERMATH_DIRECT_PORT: "8443", AFTERMATH_DIRECT_PUBLIC: "box:443", AFTERMATH_DIRECT_TRUST_PROXY: "1", AFTERMATH_AUTH_URL: "https://auth.example.com" });
  });
});

import { type AccountContext, SANDBOX_ENV_KEYS } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { childEnvFor, childEnvOptionsFor, PASS_THROUGH_ENV_KEYS } from "./account-env.js";

/** C0 trust §2: a sandboxed agent's child env is an allowlist; an owner chat keeps the denylist. */

const account: AccountContext = { id: "acc-1", kind: "claude", configDir: "/cfg/acc-1" };

const SECRETS = ["GITHUB_TOKEN", "NPM_TOKEN", "OPENAI_API_KEY", "SSH_AUTH_SOCK", "FOO"] as const;
const PROXIES = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"] as const;

const serverEnv: Record<string, string> = {
  ...Object.fromEntries(SANDBOX_ENV_KEYS.map((key) => [key, `v-${key}`])),
  ...Object.fromEntries(PASS_THROUGH_ENV_KEYS.map((key) => [key, "1"])),
  ...Object.fromEntries(PROXIES.map((key) => [key, `v-${key}`])),
  ...Object.fromEntries(SECRETS.map((key) => [key, `secret-${key}`])),
  GIT_EXEC_PATH: "/opt/git/libexec",
  GIT_DIR: "/elsewhere/.git",
  ANTHROPIC_API_KEY: "sk-ant-owner",
  CLAUDE_CONFIG_DIR: "/owner/.claude",
  AFTERMATH_TOKEN: "private",
};

const allowlist = (extraAllow: ReadonlyArray<string> = []) =>
  childEnvFor(account, undefined, { mode: "allowlist", extraAllow }, serverEnv);

describe("childEnvFor allowlist (sandboxed threads)", () => {
  it("drops tokens, sockets and anything unlisted", () => {
    const env = allowlist();
    for (const key of SECRETS) expect(env[key], key).toBeUndefined();
  });

  it("keeps the sandboxed suite's keys, PLAYWRIGHT_BROWSERS_PATH included", () => {
    const env = allowlist();
    expect(SANDBOX_ENV_KEYS).toContain("PLAYWRIGHT_BROWSERS_PATH");
    for (const key of SANDBOX_ENV_KEYS) expect(env[key], key).toBe(`v-${key}`);
  });

  it("keeps the owner's pass-through switches and the proxy variables in both cases", () => {
    const env = allowlist();
    for (const key of ["DISABLE_TELEMETRY", "DISABLE_ERROR_REPORTING", "DISABLE_AUTOUPDATER"]) expect(env[key], key).toBe("1");
    for (const key of PROXIES) expect(env[key], key).toBe(`v-${key}`);
  });

  it("keeps the adapter's own variables: the account's config dirs and GIT_EXEC_PATH", () => {
    const env = allowlist();
    expect(env.CLAUDE_CONFIG_DIR).toBe("/cfg/acc-1");
    expect(env.ANTHROPIC_CONFIG_DIR).toBe("/cfg/acc-1/anthropic");
    expect(env.GIT_EXEC_PATH).toBe("/opt/git/libexec");
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.AFTERMATH_TOKEN).toBeUndefined();
  });

  it("keeps the project's extraAllow names, but never a stripped one", () => {
    const env = allowlist(["FOO", "ANTHROPIC_API_KEY", "AFTERMATH_TOKEN", "GIT_DIR"]);
    expect(env.FOO).toBe("secret-FOO");
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.AFTERMATH_TOKEN).toBeUndefined();
    expect(env.GIT_DIR).toBeUndefined();
  });

  it("adds the test-API keys after the filter", () => {
    const env = childEnvFor(account, { url: "http://127.0.0.1:4000" }, { mode: "allowlist", extraAllow: [] }, serverEnv);
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:4000");
    expect(env.ANTHROPIC_API_KEY).toBe("aftermath-e2e-fake-key");
  });

  it("the turn's agentEnv still applies after it (as the adapter merges it)", () => {
    const env = { ...allowlist(), ...{ FOO: "from-agent-env", PATH: "/agent/bin" } };
    expect(env.FOO).toBe("from-agent-env");
    expect(env.PATH).toBe("/agent/bin");
  });
});

describe("childEnvFor denylist (owner chats)", () => {
  it("is unchanged: everything not stripped passes", () => {
    const env = childEnvFor(account, undefined, { mode: "denylist", extraAllow: [] }, serverEnv);
    for (const key of SECRETS) expect(env[key], key).toBe(`secret-${key}`);
    for (const key of SANDBOX_ENV_KEYS) expect(env[key], key).toBe(`v-${key}`);
    expect(env.GIT_EXEC_PATH).toBe("/opt/git/libexec");
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.AFTERMATH_TOKEN).toBeUndefined();
    expect(env.CLAUDE_CONFIG_DIR).toBe("/cfg/acc-1");
  });

  it("is the default", () => {
    const viaDefault = childEnvFor(account, undefined, undefined, serverEnv);
    expect(viaDefault).toEqual(childEnvFor(account, undefined, { mode: "denylist", extraAllow: [] }, serverEnv));
  });
});

describe("childEnvOptionsFor", () => {
  it("is the allowlist when the turn carries agentEnvAllow, else the denylist", () => {
    expect(childEnvOptionsFor(["FOO"])).toEqual({ mode: "allowlist", extraAllow: ["FOO"] });
    expect(childEnvOptionsFor([])).toEqual({ mode: "allowlist", extraAllow: [] });
    expect(childEnvOptionsFor(undefined).mode).toBe("denylist");
  });
});

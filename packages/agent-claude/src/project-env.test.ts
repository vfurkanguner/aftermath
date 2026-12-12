import type { AccountContext } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { childEnvFor, childEnvOptionsFor, FAKE_API_KEY, projectEnvFor, unexpectedOwnEnvKey } from "./account-env.js";

/**
 * Project environments (cloud spec UX 2): the project's vars and secrets reach the child past the
 * sandboxed allowlist (they are applied after it, as `runTurn` builds `env`), stripped names never.
 */

const account: AccountContext = { id: "acc-1", kind: "claude", configDir: "/cfg/acc-1" };
const serverEnv = { PATH: "/usr/bin", HOME: "/home/me", OWNER_ONLY: "x" };
const testApi = { url: "http://127.0.0.1:4999" };

const projectEnv = {
  DATABASE_URL: "postgres://db",
  API_TOKEN: "secret-token",
  ANTHROPIC_API_KEY: "sk-ant-project",
  AFTERMATH_TOKEN: "nope",
  CLAUDE_CONFIG_DIR: "/elsewhere",
  NODE_OPTIONS: "--require evil",
};

/** What `runTurn` does: the filtered env, then the project's, then the turn's agent env. */
const turnEnv = (allowlist: boolean, api?: typeof testApi) => ({
  ...childEnvFor(account, api, childEnvOptionsFor(allowlist ? [] : undefined), serverEnv),
  ...projectEnvFor(projectEnv, api),
});

describe("projectEnvFor", () => {
  it("a sandboxed card turn's allowlist still lets the project's own vars and secrets through", () => {
    const env = turnEnv(true);
    expect(env.DATABASE_URL).toBe("postgres://db");
    expect(env.API_TOKEN).toBe("secret-token");
    expect(env.OWNER_ONLY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-project");
    expect(unexpectedOwnEnvKey(env)).toBeNull();
  });

  it("drops AFTERMATH_* and stripped names, the account's config dir stays its own", () => {
    const env = turnEnv(false);
    expect(env.AFTERMATH_TOKEN).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.CLAUDE_CONFIG_DIR).toBe("/cfg/acc-1");
    expect(unexpectedOwnEnvKey(env)).toBeNull();
  });

  it("on the test-API tier the fake key stays the only key", () => {
    const env = turnEnv(true, testApi);
    expect(env.ANTHROPIC_API_KEY).toBe(FAKE_API_KEY);
    expect(env.API_TOKEN).toBe("secret-token");
  });

  it("none: nothing", () => {
    expect(projectEnvFor(undefined, undefined)).toEqual({});
  });
});

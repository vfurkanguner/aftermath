import { claudeAccountRecipe } from "@aftermath/agent-claude";
import { codexAccountRecipe } from "@aftermath/agent-codex";
import type { AccountContext } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { authCommand, parseAntigravityAuthIdentity, parseCodexAuthIdentity } from "./account-cli.js";

/* Codex as a second agent: the account CLI's commands for a Codex account. */

const packaged = { profile: "packaged", scriptedAgentDir: undefined, diagnostics: false, testClaudeApi: undefined, testAccountCli: undefined } as unknown as Parameters<typeof authCommand>[3];
const codex: AccountContext = { id: "acc-c", kind: "codex", configDir: "/data/accounts/acc-c/config" };
const claude: AccountContext = { id: "claude-default", kind: "claude", configDir: null };

describe("authCommand for a Codex account", () => {
  test("login runs `codex login` with the account's CODEX_HOME, no inherited OpenAI key", () => {
    const before = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-inherited";
    try {
      const command = authCommand(codex, "login", codexAccountRecipe, packaged);
      expect(command?.file).toBe("codex");
      expect(command?.args).toEqual(["login"]);
      expect(command?.env.CODEX_HOME).toBe("/data/accounts/acc-c/config");
      expect(command?.env.OPENAI_API_KEY).toBeUndefined();
      expect(authCommand(codex, "status", codexAccountRecipe, packaged)?.args).toEqual(["login", "status"]);
    } finally {
      if (before === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = before;
    }
  });

  test("install runs npm for Codex only, and never in a test run", () => {
    expect(authCommand(codex, "install", codexAccountRecipe, packaged)).toMatchObject({
      file: "npm",
      args: ["install", "-g", "@openai/codex"],
    });
    expect(authCommand(claude, "install", claudeAccountRecipe, packaged)).toBeNull();
    const testRun = { ...packaged, profile: "dev", testAccountCli: "/stand-in" } as typeof packaged;
    expect(authCommand(codex, "install", codexAccountRecipe, testRun)).toBeNull();
  });
});

describe("parseAntigravityAuthIdentity and parseCodexAuthIdentity", () => {
  test("parses `agy login --status` text output with email and auth method", () => {
    expect(parseAntigravityAuthIdentity("Signed in as dev@example.com (Google OAuth).\n")).toEqual({
      name: null,
      email: "dev@example.com",
      orgName: null,
      plan: null,
      authMethod: "Google OAuth",
    });
    expect(parseAntigravityAuthIdentity("Not signed in.\n")).toBeNull();
  });

  test("parses `codex login status` method and optional email", () => {
    expect(parseCodexAuthIdentity("Logged in using ChatGPT\n")).toEqual({
      name: null,
      email: null,
      orgName: null,
      plan: null,
      authMethod: "ChatGPT",
    });
    expect(parseCodexAuthIdentity("")).toBeNull();
  });
});

import { expect, test } from "vite-plus/test";
import { credentialHoldApplies } from "./chat-service.js";

/** Settings › Agent account: which turns the managed host's credential hold is asked for. */

const owner = { agent: "claude", accountConfigDir: null, projectEnv: {} };

test("a Claude turn on the default account with no project key is asked about the hold", () => {
  expect(credentialHoldApplies(owner)).toBe(true);
  // Plain project vars are not a key.
  expect(credentialHoldApplies({ ...owner, projectEnv: { LOG_LEVEL: "debug" } })).toBe(true);
  // An empty secret is no key: the CLI would fall back to its login.
  expect(credentialHoldApplies({ ...owner, projectEnv: { ANTHROPIC_API_KEY: "  " } })).toBe(true);
});

test("an owner turn in a project with its own ANTHROPIC_API_KEY (BYOK) is never held", () => {
  // The owner's turn gets the project's secrets: it runs on the project's key, not the subscription.
  expect(credentialHoldApplies({ ...owner, projectEnv: { ANTHROPIC_API_KEY: "sk-ant-project-key" } })).toBe(false);
  // A grantee's turn in the same project gets no secrets (`projectEnvOf(..., { secrets: false })`): held.
  expect(credentialHoldApplies({ ...owner, projectEnv: { LOG_LEVEL: "debug" } })).toBe(true);
});

test("an added account or another agent is never asked", () => {
  expect(credentialHoldApplies({ ...owner, accountConfigDir: "/data/accounts/acc-1/config" })).toBe(false);
  expect(credentialHoldApplies({ ...owner, agent: "codex" })).toBe(false);
});

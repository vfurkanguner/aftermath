import { describe, expect, test } from "vite-plus/test";
import {
  AGENT_ENV_ALLOW_DEFAULT,
  AGENT_ENV_ALLOW_MAX,
  agentEnvAllowIssue,
  formatAgentEnvAllow,
  parseAgentEnvAllow,
} from "./settings.js";

const names = (n: number, prefix = "N"): string[] => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

describe("parseAgentEnvAllow", () => {
  test("nothing stored is the default (none)", () => {
    expect(parseAgentEnvAllow(undefined)).toBe(AGENT_ENV_ALLOW_DEFAULT);
    expect(parseAgentEnvAllow(undefined)).toEqual([]);
  });

  test("an empty or blank value is none", () => {
    expect(parseAgentEnvAllow("")).toEqual([]);
    expect(parseAgentEnvAllow("  ,\n\t, ")).toEqual([]);
  });

  test("splits on commas and any whitespace, in order", () => {
    expect(parseAgentEnvAllow("SHELL,TERM")).toEqual(["SHELL", "TERM"]);
    expect(parseAgentEnvAllow(" SHELL ,  TERM\nNVM_DIR\tPNPM_HOME,,_X ")).toEqual(["SHELL", "TERM", "NVM_DIR", "PNPM_HOME", "_X"]);
  });

  test("drops invalid names: leading digit, punctuation, wildcards, assignments", () => {
    expect(parseAgentEnvAllow("1ABC, A-B, XDG_*, FOO=bar, $HOME, É, ok_1")).toEqual(["ok_1"]);
  });

  test("keeps case (env names are case-sensitive)", () => {
    expect(parseAgentEnvAllow("https_proxy HTTPS_PROXY")).toEqual(["https_proxy", "HTTPS_PROXY"]);
  });

  test("keeps the first of each duplicate", () => {
    expect(parseAgentEnvAllow("A, B, A, C, B")).toEqual(["A", "B", "C"]);
  });

  test(`caps at ${AGENT_ENV_ALLOW_MAX} names, counted after duplicates are removed`, () => {
    const many = names(AGENT_ENV_ALLOW_MAX + 6);
    expect(parseAgentEnvAllow(many.join(","))).toEqual(many.slice(0, AGENT_ENV_ALLOW_MAX));
    const withDupes = [...names(AGENT_ENV_ALLOW_MAX), ...names(AGENT_ENV_ALLOW_MAX)];
    expect(parseAgentEnvAllow(withDupes.join(" "))).toHaveLength(AGENT_ENV_ALLOW_MAX);
  });
});

describe("agentEnvAllowIssue", () => {
  test("a valid list, an empty one, or exactly the cap is fine", () => {
    expect(agentEnvAllowIssue("SHELL, TERM")).toBeNull();
    expect(agentEnvAllowIssue("")).toBeNull();
    expect(agentEnvAllowIssue(names(AGENT_ENV_ALLOW_MAX).join(","))).toBeNull();
  });

  test("names the first invalid token", () => {
    expect(agentEnvAllowIssue("SHELL, XDG_*, 9X")).toEqual({ kind: "invalid-name", name: "XDG_*" });
  });

  test("more distinct names than the cap is too many; duplicates do not count", () => {
    expect(agentEnvAllowIssue(names(AGENT_ENV_ALLOW_MAX + 1).join(","))).toEqual({ kind: "too-many" });
    expect(agentEnvAllowIssue([...names(AGENT_ENV_ALLOW_MAX), "N0", "N1"].join(","))).toBeNull();
  });
});

test("formatAgentEnvAllow round-trips through parseAgentEnvAllow", () => {
  const list = ["SHELL", "TERM", "NVM_DIR"];
  expect(formatAgentEnvAllow(list)).toBe("SHELL, TERM, NVM_DIR");
  expect(parseAgentEnvAllow(formatAgentEnvAllow(list))).toEqual(list);
  expect(formatAgentEnvAllow([])).toBe("");
});

import type { Account, RateLimitStatus } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { checkableAccounts, dueChecks } from "./auto-check";

const NOW = Date.parse("2026-12-18T12:00:00Z");
const acc = (id: string, kind: Account["kind"], more: Partial<Account> = {}): Account =>
  ({ id, kind, name: id, isDefault: true, identity: null, status: "ok", ...more }) as unknown as Account;
const read = (accountId: string, minutesAgo: number, resetsAt: string | null = null): RateLimitStatus =>
  ({ agent: "claude", accountId, window: "five_hour", status: "allowed", usedPct: 1, resetsAt, observedAt: new Date(NOW - minutesAgo * 60_000).toISOString() });
const due = (accounts: Account[], limits: RateLimitStatus[]) => dueChecks(accounts, limits, NOW).map((a) => a.id);

describe("the usage checks the status bar starts by itself", () => {
  it("asks a signed-in Antigravity or Codex account with no reading, never Claude before its first turn", () => {
    expect(due([acc("c", "claude"), acc("x", "codex"), acc("ag", "antigravity"), acc("m", "muse")], [])).toEqual(["x", "ag"]);
    expect(due([acc("ag", "antigravity", { status: "unknown" })], [])).toEqual([]);
  });

  it("asks again when a reading is old or its window has reset", () => {
    const named = { identity: { name: null, email: "a@example.com", orgName: null, plan: null, authMethod: null } };
    const list = [acc("c", "claude"), acc("x", "codex", named), acc("ag", "antigravity")];
    expect(due(list, [read("c", 4), read("x", 20), read("ag", 20)])).toEqual([]);
    expect(due(list, [read("c", 6), read("x", 31), read("ag", 31)])).toEqual(["c", "x", "ag"]);
    expect(due(list, [read("c", 1, "2026-12-18T11:59:00Z"), read("x", 1), read("ag", 1)])).toEqual(["c"]);
  });

  it("asks Codex for its name, and never a signed-out account or one on an API key", () => {
    expect(due([acc("x", "codex")], [read("x", 1)])).toEqual(["x"]);
    expect(checkableAccounts([acc("a", "claude", { status: "needs-login" }), acc("b", "codex", { signedOut: true, status: "unknown" }), acc("d", "antigravity", { apiKey: true })])).toEqual([]);
  });
});

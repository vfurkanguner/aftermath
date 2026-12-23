import type { Account, McpServersList, RateLimitStatus } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  busyMachines,
  connectedMcpServers,
  keepAwakeHint,
  sandboxHint,
  sandboxWarnings,
  usageAccounts,
  usageChipItems,
  usageHint,
  usageUpdatedAt,
  leftPercent,
  leftText,
} from "./status-bar-words";

const list = (servers: ReadonlyArray<{ name: string; status?: string }>, managed: ReadonlyArray<{ name: string; status?: string }> = []): McpServersList =>
  ({
    configured: servers.map((s) => ({ ...s, source: "user", transport: "stdio", overridden: false, viewTools: [] })),
    managed: managed.map((s) => ({ ...s, id: s.name, transport: "stdio", command: "x", args: [], viewTools: [] })),
    secretsKept: true,
  }) as unknown as McpServersList;

describe("status bar words", () => {
  it("shows the 5-hour window's share left, a dash before a reading", () => {
    expect(leftPercent(13)).toBe("13%");
    expect(leftPercent(100)).toBe("100%");
    expect(leftPercent(null)).toBe("—");
    expect(leftPercent(undefined)).toBe("—");
    expect(leftText(13)).toBe("13% left");
    expect(leftText(null)).toBe("—");
  });

  it("counts the sandbox paths that carry an issue", () => {
    expect(sandboxWarnings(undefined)).toBe(0);
    expect(sandboxWarnings([null, null])).toBe(0);
    expect(sandboxWarnings(["missing", null, "not-absolute"])).toBe(2);
    expect(sandboxHint(1)).toBe("Sandbox: 1 warning");
    expect(sandboxHint(2)).toBe("Sandbox: 2 warnings");
  });

  it("counts connected MCP servers once per name across projects", () => {
    const a = list([{ name: "github", status: "connected" }, { name: "slack", status: "failed" }], [{ name: "db", status: "connected" }]);
    const b = list([{ name: "github", status: "connected" }, { name: "linear" }]);
    expect(connectedMcpServers([a, b])).toBe(2);
    expect(connectedMcpServers([])).toBe(0);
  });

  it("counts machines with a run going as busy", () => {
    expect(busyMachines([{ state: "working" }, { state: "waiting" }, { state: "asleep" }, { state: "working" }])).toBe(2);
    expect(busyMachines([])).toBe(0);
  });

  it("names the Power mode and what the Mac does now", () => {
    expect(keepAwakeHint(undefined, undefined)).toBe("Keep this Mac awake while agents run");
    expect(keepAwakeHint("While Claude is working", true)).toBe("Keep this Mac awake while agents run · While Claude is working · Awake now");
    expect(keepAwakeHint("Never", false)).toBe("Keep this Mac awake while agents run · Never · Not now");
  });
});

const NOW = Date.parse("2026-12-18T12:00:00Z");
const account = (id: string, kind: Account["kind"], isDefault: boolean, plan: string | null = null): Account =>
  ({ id, kind, name: id, isDefault, identity: plan === null ? null : { name: null, email: null, orgName: null, plan, authMethod: null } }) as unknown as Account;
const limit = (accountId: string, window: string, usedPct: number | null, observedAt = "2026-12-18T11:59:00Z"): RateLimitStatus => ({
  agent: "claude",
  accountId,
  window,
  status: "allowed",
  usedPct,
  resetsAt: "2026-12-18T13:12:00Z",
  observedAt,
});

describe("the usage chip and its popover", () => {
  const accounts = [account("work", "claude", true, "max"), account("home", "claude", false, "pro"), account("oa", "codex", true), account("ag", "antigravity", true)];
  const limits = [
    limit("work", "five_hour", 87),
    limit("work", "seven_day", 41),
    limit("home", "five_hour", 12),
    limit("oa", "five_hour", 34, "2026-12-18T11:30:00Z"),
  ];

  it("reads the selected Claude account first, then the other agents with a 5-hour reading", () => {
    expect(usageChipItems(accounts, limits, NOW)).toEqual([
      { kind: "claude", accountId: "work", percent: "13%" },
      { kind: "codex", accountId: "oa", percent: "66%" },
    ]);
    expect(usageChipItems([account("work", "claude", true)], [], NOW)).toEqual([{ kind: "claude", accountId: "work", percent: "—" }]);
    expect(usageChipItems([], limits, NOW)).toEqual([]);
    expect(usageHint("codex")).toBe("Codex usage left in this 5-hour window");
  });

  it("lists every signed-in account of all four agents, the one in use first, with its 5-hour and weekly meters", () => {
    const loggedOut = { ...account("gone", "codex", false), status: "needs-login" } as Account;
    const shown = usageAccounts([...accounts, account("mu", "muse", true), loggedOut], limits, NOW);
    expect(shown.map((a) => [a.accountId, a.detail])).toEqual([
      ["work", "Claude · Max · in use"],
      ["home", "Claude · Pro"],
      ["oa", "Codex · in use"],
      ["ag", "Antigravity · in use"],
      ["mu", "Muse · in use"],
    ]);
    expect(shown.find((a) => a.accountId === "ag")!.meters).toEqual([]);
    expect(shown[0]!.meters).toEqual([
      { window: "five_hour", label: "5-hour window", reset: "resets in 1 h 12 m", left: 13, low: true },
      { window: "seven_day", label: "This week", reset: "resets in 1 h 12 m", left: 59, low: false },
    ]);
    expect(usageUpdatedAt(limits, shown)).toBe("2026-12-18T11:59:00Z");
    expect(usageUpdatedAt(limits, [])).toBeNull();
  });

  it("keeps a selected account that needs login out of the popover", () => {
    const loggedOut = { ...account("oa", "codex", true), status: "needs-login" } as Account;
    const shown = usageAccounts([loggedOut, account("oa2", "codex", false)], [], NOW);
    expect(shown.map((a) => a.accountId)).toEqual(["oa2"]);
  });
});

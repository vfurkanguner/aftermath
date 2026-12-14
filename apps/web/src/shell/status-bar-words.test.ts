import type { McpServersList } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { busyMachines, connectedMcpServers, keepAwakeHint, sandboxHint, sandboxWarnings, usedPercent } from "./status-bar-words";

const list = (servers: ReadonlyArray<{ name: string; status?: string }>, managed: ReadonlyArray<{ name: string; status?: string }> = []): McpServersList =>
  ({
    configured: servers.map((s) => ({ ...s, source: "user", transport: "stdio", overridden: false, viewTools: [] })),
    managed: managed.map((s) => ({ ...s, id: s.name, transport: "stdio", command: "x", args: [], viewTools: [] })),
    secretsKept: true,
  }) as unknown as McpServersList;

describe("status bar words", () => {
  it("shows the 5-hour window's used share, a dash before a reading", () => {
    expect(usedPercent(13)).toBe("87%");
    expect(usedPercent(100)).toBe("0%");
    expect(usedPercent(null)).toBe("—");
    expect(usedPercent(undefined)).toBe("—");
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

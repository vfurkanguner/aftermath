import { describe, expect, it } from "vite-plus/test";
import type { ListeningPort, PortWorkspace } from "@aftermath/contracts";
import { distinctPorts, EXTERNAL_KEY, portCounts, portGroups, portsHeaderCounts, portsHint, portUrl } from "./status-ports-words";

const ws = (key: string, label: string): PortWorkspace => ({ key, projectId: "p", worktreeId: null, label, root: `/x/${label}` });
const port = (n: number, workspace: PortWorkspace | null, address = `127.0.0.1:${n}`): ListeningPort => ({
  port: n,
  address,
  pid: n,
  process: "node",
  cwd: workspace?.root ?? null,
  workspace,
});

const app = ws("project:a", "app");
const card = ws("worktree:w", "Card title");
const PORTS = [port(2432, null), port(3000, app), port(4799, app, "[::1]:4799"), port(5173, card), port(9277, null)];

describe("status bar ports words", () => {
  it("counts workspace and external ports", () => {
    const c = portCounts(PORTS);
    expect(c).toEqual({ workspace: 3, external: 2 });
    expect(portsHint(c)).toBe("3 ports in your workspaces · 2 other ports");
    expect(portsHint({ workspace: 1, external: 1 })).toBe("1 port in your workspaces · 1 other port");
    expect(portsHeaderCounts(c)).toBe("3 workspace · 2 external");
  });

  it("groups by workspace by name, External last", () => {
    const groups = portGroups(PORTS);
    expect(groups.map((g) => [g.key, g.label, g.ports.map((p) => p.port)])).toEqual([
      ["project:a", "app", [3000, 4799]],
      ["worktree:w", "Card title", [5173]],
      [EXTERNAL_KEY, "External", [2432, 9277]],
    ]);
    expect(portGroups([])).toEqual([]);
    expect(portGroups([port(1, app)]).map((g) => g.key)).toEqual(["project:a"]);
  });

  it("counts a port bound on IPv4 and IPv6 by one process once", () => {
    const both = [port(5173, app, "127.0.0.1:5173"), port(5173, app, "[::1]:5173"), port(9277, null)];
    const ports = distinctPorts(both);
    expect(ports.map((p) => p.address)).toEqual(["127.0.0.1:5173", "127.0.0.1:9277"]);
    expect(portCounts(ports)).toEqual({ workspace: 1, external: 1 });
  });

  it("opens localhost", () => {
    expect(portUrl(3000)).toBe("http://localhost:3000");
  });
});

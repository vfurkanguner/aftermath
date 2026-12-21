import type { ListeningPort, PortWorkspace } from "@aftermath/contracts";

/*
 * The status bar's Ports (2026-12-15): the words, the counts and the groups. The server says which
 * workspace each port is in (`ListPorts`); nothing here decides it again.
 */

export const PORTS_TITLE = "Ports";
export const PORTS_EMPTY = "No ports open";
export const EXTERNAL_LABEL = "External";

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export interface PortCounts {
  readonly workspace: number;
  readonly external: number;
}

/**
 * One row per process and port: a dev server bound to both `127.0.0.1:5173` and `[::1]:5173`
 * (Vite, Next on `localhost`) is one port, not two. The first address in the server's order is kept.
 */
export const distinctPorts = (ports: ReadonlyArray<ListeningPort>): ListeningPort[] => {
  const seen = new Set<string>();
  return ports.filter((p) => {
    const key = `${p.pid}:${p.port}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export const portCounts = (ports: ReadonlyArray<ListeningPort>): PortCounts => {
  let workspace = 0;
  for (const p of ports) if (p.workspace !== null) workspace += 1;
  return { workspace, external: ports.length - workspace };
};

/** The tooltip: "26 ports in your workspaces · 45 other ports". */
export const portsHint = (c: PortCounts): string =>
  `${plural(c.workspace, "port", "ports")} in your workspaces · ${plural(c.external, "other port", "other ports")}`;

/** The header's counts: "26 workspace · 45 external". */
export const portsHeaderCounts = (c: PortCounts): string => `${c.workspace} workspace · ${c.external} external`;

export interface PortGroup {
  /** The workspace's key, or `external`. */
  readonly key: string;
  readonly label: string;
  readonly workspace: PortWorkspace | null;
  readonly ports: ReadonlyArray<ListeningPort>;
}

export const EXTERNAL_KEY = "external";

/** One group per workspace (by name), in the server's port order inside each, then External last. */
export const portGroups = (ports: ReadonlyArray<ListeningPort>): PortGroup[] => {
  const byKey = new Map<string, { workspace: PortWorkspace; ports: ListeningPort[] }>();
  const external: ListeningPort[] = [];
  for (const p of ports) {
    if (p.workspace === null) {
      external.push(p);
      continue;
    }
    const g = byKey.get(p.workspace.key);
    if (g === undefined) byKey.set(p.workspace.key, { workspace: p.workspace, ports: [p] });
    else g.ports.push(p);
  }
  const groups: PortGroup[] = [...byKey.entries()]
    .map(([key, g]) => ({ key, label: g.workspace.label, workspace: g.workspace, ports: g.ports }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
  if (external.length > 0) groups.push({ key: EXTERNAL_KEY, label: EXTERNAL_LABEL, workspace: null, ports: external });
  return groups;
};

/** What a row opens in the browser pane. */
export const portUrl = (port: number): string => `http://localhost:${port}`;

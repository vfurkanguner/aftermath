import {
  type ColumnPlacement,
  type Machine,
  type MachineQualification,
  type PlacementCandidate,
  type PlacementNeed,
  placementSatisfiable,
  qualifyMachines,
  type RunnerOs,
} from "@aftermath/contracts";

/*
 * Runner machines (AFT-627), the board settings' view: the Machines list as the matcher sees it,
 * and per column which machines qualify and whether any ever could. Pure, tested apart from React.
 */

/** A Machines row as a placement candidate: reachable when it is this Mac or its link is up. */
export const candidateOf = (m: Machine): PlacementCandidate => ({
  id: m.id,
  name: m.name,
  isThisMac: m.kind === "this-mac",
  reachable: m.kind === "this-mac" || m.route !== null,
  capabilities: m.capabilities,
});

export interface ColumnView {
  readonly rows: readonly MachineQualification[];
  /** No known machine could ever meet the column's requirement (connected or not). */
  readonly unmet: boolean;
}

/** Only the machines this Mac can use (paired or this Mac): a listed one it never connected to cannot run anything. */
export const columnView = (placement: ColumnPlacement, machines: readonly Machine[]): ColumnView => {
  const candidates = machines.filter((m) => m.connected).map(candidateOf);
  return { rows: qualifyMachines(placement, candidates), unmet: !placementSatisfiable(placement, candidates) };
};

/** `list` with `item` added or removed. */
export const toggled = <T extends string>(list: readonly T[], item: T, on: boolean): T[] => (on ? [...new Set([...list, item])] : list.filter((x) => x !== item));

export const withOs = (p: ColumnPlacement, os: RunnerOs, on: boolean): ColumnPlacement => ({ ...p, os: toggled(p.os, os, on) });
export const withNeed = (p: ColumnPlacement, need: PlacementNeed, on: boolean): ColumnPlacement => ({ ...p, needs: toggled(p.needs, need, on) });
export const withMachine = (p: ColumnPlacement, id: string, on: boolean): ColumnPlacement => ({ ...p, machineIds: toggled(p.machineIds, id, on) });

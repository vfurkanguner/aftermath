import {
  type ColumnPlacement,
  defaultProjectPlacement,
  type Machine,
  type PlacementColumn,
  type ProjectPlacement,
} from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { actionErrorCopy } from "./board";
import { call, onConnected } from "./connection";
import { isRemoteWindow } from "@/remote/remote-config";

/*
 * Shared reactive store for a project's per-column runner machine placement (`ProjectPlacement`)
 * plus a lightweight cache of known machine names/kinds. Keeps Board column headers, Workflow
 * column settings, and Advanced › Runner machines synchronized without extra RPCs.
 */

type Listener = () => void;

const placements = new Map<string, ProjectPlacement>();
const defaultPlacements = new Map<string, ProjectPlacement>();
const watchedProjects = new Map<string, number>();
const inFlight = new Set<string>();
const listeners = new Set<Listener>();
const machineMeta = new Map<string, { readonly name: string; readonly kind: Machine["kind"] }>();
let machineMetaVersion = 0;
let reconnectHookInstalled = false;

const fallbackPlacement = (projectId: string): ProjectPlacement => {
  let cached = defaultPlacements.get(projectId);
  if (cached === undefined) {
    cached = defaultProjectPlacement(projectId);
    defaultPlacements.set(projectId, cached);
  }
  return cached;
};

const notify = (): void => {
  for (const l of listeners) l();
};

const subscribe = (l: Listener): (() => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

/** Records machine names/kinds observed from `WatchMachines` so closed column triggers show labels. */
export const rememberMachines = (list: ReadonlyArray<Machine>): void => {
  let changed = false;
  for (const m of list) {
    const prev = machineMeta.get(m.id);
    if (prev === undefined || prev.name !== m.name || prev.kind !== m.kind) {
      machineMeta.set(m.id, { name: m.name, kind: m.kind });
      changed = true;
    }
  }
  if (changed) {
    machineMetaVersion += 1;
    notify();
  }
};

export const cachedMachine = (id: string): { readonly name: string; readonly kind: Machine["kind"] } | undefined =>
  machineMeta.get(id);

export const useKnownMachinesVersion = (): number =>
  useSyncExternalStore(
    subscribe,
    () => machineMetaVersion,
    () => machineMetaVersion,
  );

let metaProbeRunning = false;
/**
 * Fetches one snapshot of `WatchMachines` only when a project's placement references a chosen
 * machine id whose name is not cached yet. Never runs for default `this-mac` placements.
 */
const probeMissingMachineNames = (p: ProjectPlacement): void => {
  if (metaProbeRunning || isRemoteWindow()) return;
  const all: ColumnPlacement[] = [
    p.implement,
    p.review,
    p.test,
    p.merge,
    ...Object.values(p.columns ?? {}),
    ...Object.values(p.mergeChecks ?? {}),
  ];
  const needsNames = all.some((c) => c.scope === "chosen" && c.machineIds.some((id) => !machineMeta.has(id)));
  if (!needsNames) return;
  metaProbeRunning = true;
  let done = false;
  let stop: (() => void) | undefined;
  const finish = (): void => {
    if (done) return;
    done = true;
    metaProbeRunning = false;
    stop?.();
  };
  stop = onConnected((client) =>
    Stream.runHead(client.WatchMachines({})).pipe(
      Effect.tap((opt) =>
        Effect.sync(() => {
          if (opt._tag === "Some") rememberMachines(opt.value);
          finish();
        }),
      ),
      Effect.catchCause(() => Effect.sync(finish)),
    ),
  );
  if (done) stop();
};

const ensureLoaded = (projectId: string): void => {
  if (placements.has(projectId) || inFlight.has(projectId)) return;
  inFlight.add(projectId);
  void call((c) => c.GetProjectPlacement({ projectId })).then((r) => {
    inFlight.delete(projectId);
    if (!r.ok) return;
    placements.set(projectId, r.value);
    probeMissingMachineNames(r.value);
    notify();
  });
};

const ensureReconnectHook = (): void => {
  if (reconnectHookInstalled) return;
  reconnectHookInstalled = true;
  onConnected(() =>
    Effect.sync(() => {
      for (const projectId of watchedProjects.keys()) ensureLoaded(projectId);
    }),
  );
};

export const useProjectPlacement = (projectId: string): ProjectPlacement => {
  useEffect(() => {
    ensureReconnectHook();
    watchedProjects.set(projectId, (watchedProjects.get(projectId) ?? 0) + 1);
    ensureLoaded(projectId);
    return () => {
      const next = (watchedProjects.get(projectId) ?? 1) - 1;
      if (next <= 0) watchedProjects.delete(projectId);
      else watchedProjects.set(projectId, next);
    };
  }, [projectId]);
  const read = useCallback(() => placements.get(projectId) ?? fallbackPlacement(projectId), [projectId]);
  return useSyncExternalStore(subscribe, read, read);
};

export const useKnownMachineMeta = (machineId: string | undefined): { readonly name: string; readonly kind: Machine["kind"] } | undefined => {
  const read = useCallback(() => (machineId === undefined ? undefined : machineMeta.get(machineId)), [machineId]);
  return useSyncExternalStore(subscribe, read, read);
};

export type PlacementSaveResult = { readonly ok: true; readonly placement: ProjectPlacement } | { readonly ok: false; readonly error: string };

export const setProjectPlacement = async (
  projectId: string,
  column: PlacementColumn,
  placement: ColumnPlacement,
): Promise<PlacementSaveResult> => {
  const prev = placements.get(projectId);
  if (prev !== undefined) {
    placements.set(projectId, { ...prev, [column]: placement });
    notify();
  }
  const r = await call((c) => c.SetProjectPlacement({ projectId, column, placement }));
  if (r.ok) {
    placements.set(projectId, r.value);
    probeMissingMachineNames(r.value);
    notify();
    return { ok: true, placement: r.value };
  }
  if (prev !== undefined) {
    placements.set(projectId, prev);
    notify();
  }
  return { ok: false, error: actionErrorCopy(r.error) };
};

export const setColumnPlacement = async (
  projectId: string,
  columnId: string,
  placement: ColumnPlacement | null,
): Promise<PlacementSaveResult> => {
  const prev = placements.get(projectId);
  const r = await call((c) => c.SetColumnPlacement({ projectId, columnId, placement }));
  if (r.ok) {
    placements.set(projectId, r.value);
    probeMissingMachineNames(r.value);
    notify();
    return { ok: true, placement: r.value };
  }
  if (prev !== undefined) {
    placements.set(projectId, prev);
    notify();
  }
  return { ok: false, error: actionErrorCopy(r.error) };
};

export const setMergeCheckPlacement = async (
  projectId: string,
  check: string,
  placement: ColumnPlacement | null,
): Promise<PlacementSaveResult> => {
  const r = await call((c) => c.SetMergeCheckPlacement({ projectId, check, placement }));
  if (r.ok) {
    placements.set(projectId, r.value);
    probeMissingMachineNames(r.value);
    notify();
    return { ok: true, placement: r.value };
  }
  return { ok: false, error: actionErrorCopy(r.error) };
};

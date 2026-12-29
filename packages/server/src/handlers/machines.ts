import { type AgentAuthSummary, MachineRpcs } from "@aftermath/contracts";
import { Context, Effect } from "effect";
import { measureHealth } from "../machines/health.js";
import type { CapabilitiesProbe } from "../machines/capabilities.js";
import type { RunnerCheckHost } from "../machines/runner-checks.js";
import type { MachinesService } from "../machines/machines-service.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";

/** The machines service, as the handlers find it. */
export class Machines extends Context.Service<Machines, MachinesService>()("aftermath/Machines") {}

/**
 * Machines (Cloud 2): the owner's list, the staged check, connecting by account or pair link (all
 * `host-only`: this Mac's own renderer); `GetHostHealth` is `open` to any signed device, so a client
 * can show this machine's health notices.
 */
export const machineHandlersLayer = (dataDir: string, agentAuth: (() => Promise<AgentAuthSummary | undefined>) | undefined, capabilities: CapabilitiesProbe, runnerChecks: RunnerCheckHost) =>
  MachineRpcs.toLayer(
    Effect.gen(function* () {
      const machines = yield* Machines;
      return {
        WatchMachines: () => machines.watch.pipe(dbBoundaryStream("WatchMachines")),
        DiagnoseMachine: ({ machineId }) => machines.diagnose(machineId).pipe(dbBoundary("DiagnoseMachine")),
        ConnectMachine: ({ machineId }) => machines.connect(machineId).pipe(dbBoundary("ConnectMachine")),
        CreateCloudHost: ({ name, size }) => machines.createCloud(name, size).pipe(dbBoundary("CreateCloudHost")),
        SleepCloudHost: ({ machineId }) => machines.sleepCloud(machineId).pipe(dbBoundary("SleepCloudHost")),
        RemoveCloudHost: ({ machineId }) => machines.removeCloud(machineId).pipe(dbBoundary("RemoveCloudHost")),
        RemoveMachine: ({ machineId }) => machines.remove(machineId).pipe(dbBoundary("RemoveMachine")),
        GetCloudUsage: () => machines.cloudUsage.pipe(dbBoundary("GetCloudUsage")),
        GetCloudBilling: ({ teamId }) => machines.cloudBilling(teamId).pipe(dbBoundary("GetCloudBilling")),
        BuyCloudPackage: (bought) => machines.buyCloudPackage(bought).pipe(dbBoundary("BuyCloudPackage")),
        ChangeCloudPackage: ({ packageId, change }) => machines.changeCloudPackage(packageId, change).pipe(dbBoundary("ChangeCloudPackage")),
        SetCloudLimit: ({ period, usd }) => machines.setCloudLimit(period, usd).pipe(dbBoundary("SetCloudLimit")),
        WakeMachine: ({ machineId }) => machines.wake(machineId).pipe(dbBoundary("WakeMachine")),
        AddServer: ({ link }) => machines.addServer(link).pipe(dbBoundary("AddServer")),
        // Settings › Agent account: the method and whether it works (never a key or an email).
        GetHostHealth: () => Effect.promise(() => measureHealth(dataDir, agentAuth)).pipe(dbBoundary("GetHostHealth")),
        // AFT-627: what this machine can run (another Mac asks it over its link, for runner placement).
        GetHostCapabilities: () => Effect.promise(() => capabilities.get()).pipe(dbBoundary("GetHostCapabilities")),
        RefreshMachineCapabilities: ({ machineId }) => machines.refreshCapabilities(machineId).pipe(dbBoundary("RefreshMachineCapabilities")),
        GetProjectPlacement: ({ projectId }) => machines.placement(projectId).pipe(dbBoundary("GetProjectPlacement")),
        SetProjectPlacement: ({ projectId, column, placement }) => machines.setPlacement(projectId, column, placement).pipe(dbBoundary("SetProjectPlacement")),
        SetColumnPlacement: ({ projectId, columnId, placement }) => machines.setColumnPlacement(projectId, columnId, placement).pipe(dbBoundary("SetColumnPlacement")),
        // AFT-629: one merge check placed on its own; and this machine running another Mac's check
        // (the asking Mac going away stops it).
        SetMergeCheckPlacement: ({ projectId, check, placement }) =>
          machines.setMergeCheckPlacement(projectId, check, placement).pipe(dbBoundary("SetMergeCheckPlacement")),
        RunMergeCheck: (payload) => Effect.promise((signal) => runnerChecks.run(payload, signal)).pipe(dbBoundary("RunMergeCheck")),
      };
    }),
  );

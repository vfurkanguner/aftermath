/*
 * The provider a cloud host runs at (spec 2026-12-11-aftermath-cloud-design.md, phase 3). The
 * control plane only ever talks to this interface; the provider's API token lives in the Worker's
 * env (a Worker secret) and nowhere else. A real adapter (Fly.io Machines, Hetzner Cloud…) is
 * written once the owner confirms the choice; until then a deployment without one answers the cloud
 * routes with 503 "cloud is not set up", and the unit tests pass a fake.
 */

export interface HostSize {
  cpus: number;
  memoryMb: number;
  diskGb: number;
}

/** The sizes a host can have. One for now: e2e and agents need 4 vCPU / 8 GB. */
export const SIZES: Record<string, HostSize> = {
  standard: { cpus: 4, memoryMb: 8192, diskGb: 40 },
};
export const DEFAULT_SIZE = "standard";

export interface CreateSpec {
  hostId: string;
  region: string;
  size: HostSize;
  image: string;
  /**
   * The host's environment: its id, kind, the auth Worker's URL and its control token. The adapter
   * passes `secret` entries through the provider's secret store, never as plain machine config.
   */
  env: Record<string, string>;
  secret: Record<string, string>;
}

export interface Created {
  machineId: string;
  volumeId: string;
  /** The DNS name clients dial (`wss://<publicHost>/noise`). */
  publicHost: string;
}

export type MachineStatus = "running" | "starting" | "stopping" | "stopped" | "gone";

export interface CloudProvider {
  readonly name: string;
  regions: readonly string[];
  create(spec: CreateSpec): Promise<Created>;
  /** Starts a stopped machine; with `image`, on that image (an update applied at wake). */
  start(machineId: string, options?: { image?: string }): Promise<void>;
  /** Stops it; its volume (code, chats, secrets) is kept. */
  stop(machineId: string): Promise<void>;
  /** Replaces a machine's image (the host restarts on it; the volume is kept). */
  update(machineId: string, image: string): Promise<void>;
  snapshot(volumeId: string): Promise<{ snapshotId: string }>;
  /** Deletes the machine and its volume. Snapshots are kept until they expire at the provider. */
  destroy(machineId: string, volumeId: string): Promise<void>;
  status(machineId: string): Promise<MachineStatus>;
}

/** A provider call that failed, with a message safe to show (never a provider token or body). */
export class ProviderError extends Error {}

/**
 * The provider this deployment is set up with. None yet: the adapter is written once the owner
 * confirms the provider (progress note of the Cloud 3 card; README "Cloud hosts").
 */
export const providerFromEnv = (_env: unknown, _fetch: typeof fetch): CloudProvider | null => null;

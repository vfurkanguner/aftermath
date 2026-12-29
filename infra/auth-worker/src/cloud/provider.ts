/*
 * The provider a cloud host runs at (spec 2026-12-11-aftermath-cloud-design.md, phase 3). The
 * control plane only ever talks to this interface; the provider's API token lives in the Worker's
 * env (a Worker secret) and nowhere else. The owner chose Hetzner Cloud (2026-12-12): `hetzner.ts`.
 *
 * A host is its **volume** (its data, identity and secrets) plus, while awake, a **server**. On a
 * provider that bills a stopped server in full (Hetzner), sleeping deletes the server and keeps the
 * volume; waking creates a new server on it. So the server id (`machineId`) changes on every wake
 * and is null while asleep; the volume id and the public address stay.
 */

export interface HostSize {
  /** Its key in `SIZES`: the provider picks its machine types by it. */
  name: SizeName;
  cpus: number;
  memoryMb: number;
  /** The data volume (code, chats, the host's identity and secrets). */
  diskGb: number;
}

export type SizeName = "standard" | "large";

/** The sizes a host can have: e2e and agents need 4 vCPU / 8 GB; large is for heavy builds. */
export const SIZES: Readonly<Record<SizeName, HostSize>> = {
  standard: { name: "standard", cpus: 4, memoryMb: 8192, diskGb: 40 },
  large: { name: "large", cpus: 8, memoryMb: 16384, diskGb: 40 },
};
export const DEFAULT_SIZE: SizeName = "standard";
export const isSizeName = (value: unknown): value is SizeName => typeof value === "string" && Object.hasOwn(SIZES, value);
/** The size a stored row names; one this version does not know is the default. */
export const sizeOf = (stored: string): HostSize => SIZES[isSizeName(stored) ? stored : DEFAULT_SIZE];

export interface CreateSpec {
  hostId: string;
  region: string;
  size: HostSize;
  image: string;
  /** The host's environment: its id, kind and the auth Worker's URL (not secret). */
  env: Record<string, string>;
  /**
   * Secrets for the host's first boot (its control token). The adapter hands them over only to that
   * boot, which writes them to the volume; a server made at a later wake reads them from there.
   */
  secret: Record<string, string>;
  /** As in `HostRef`. */
  cold?: boolean;
}

/** What the control plane keeps of a host to act on it. */
export interface HostRef {
  hostId: string;
  region: string;
  size: HostSize;
  /** The server while awake; null while asleep (or before one was made). */
  machineId: string | null;
  volumeId: string;
  /** The host's environment again (a new server at wake gets it). */
  env: Record<string, string>;
  /** Not on a ready server: the one it was given never started. */
  cold?: boolean;
}

export interface Created {
  machineId: string;
  volumeId: string;
  /** The name or address clients dial (`wss://<publicHost>/noise`); the same across wakes. */
  publicHost: string;
}

export interface Woken {
  machineId: string;
  /** Set when a new volume was made (`restore`). */
  volumeId?: string;
  publicHost: string;
}

export interface CloudProvider {
  readonly name: string;
  /** Server time is billed in started units of this many seconds, each in full. */
  readonly billedUnitS: number;
  regions: readonly string[];
  /** Makes the volume (and public address) and a first server on them, booted on `image`. */
  create(spec: CreateSpec): Promise<Created>;
  /**
   * Wakes a sleeping host on `image`: a server on its volume. Its new `machineId`. A volume that is
   * gone is a `DiskGoneError`, unless `restore` is given: then a new one is made and the server
   * fills it from the last backup first, with the new secrets.
   */
  start(host: HostRef, image: string, restore?: { secret: Record<string, string> }): Promise<Woken>;
  /** Puts it to sleep, keeping its volume. The `machineId` it keeps (null: the server is gone). */
  stop(host: HostRef): Promise<{ machineId: string | null }>;
  /** Restarts a running host on `image` (the volume is kept). Its `machineId` after. `stopped` runs once the old server is gone, before a new one is made. */
  update(host: HostRef, image: string, stopped: () => Promise<unknown>): Promise<Woken>;
  /** A point-in-time copy at the provider. */
  snapshot(host: HostRef): Promise<{ snapshotId: string }>;
  /** Deletes one snapshot (billed per GB-month while kept). Idempotent: one already gone is fine. */
  deleteSnapshot(snapshotId: string): Promise<void>;
  /**
   * What the provider has for a host id (found by its label, not by stored ids): for a creation
   * or wake whose answer never reached the control plane.
   */
  find(hostId: string): Promise<{ machineId: string | null; volumeId: string | null; publicHost: string | null }>;
  /**
   * Host ids of this deployment's servers (only servers: never a volume, an address or a
   * snapshot). For the orphan sweep; empty when the deployment has no id of its own.
   */
  serverHostIds(): Promise<string[]>;
  /** Deletes everything the host has there: server, volume, address, snapshots. Idempotent. */
  destroy(host: HostRef): Promise<void>;
  /** Ready servers (`warm.ts`); absent where they cannot be told apart from another deployment's. */
  readonly warm?: {
    /** What they are made from now; one made from another image is replaced. */
    readonly osImage: string;
    /** Makes one, never booted, that will run `userData` when a host first turns it on. Its server id. */
    make(spec: { id: string; region: string; size: SizeName; userData: string }): Promise<string>;
    /** Deletes a ready server, by its server id too when that is known (one given to a host is no longer found by `id`). */
    drop(id: string, serverId: string | null): Promise<void>;
    /** This deployment's, but for those given to a host. */
    list(): Promise<{ id: string; off: boolean }[]>;
  };
}

/** A provider call that failed, with a message safe to show (never a provider token or body). */
export class ProviderError extends Error {}

/** The host's volume no longer exists at the provider. */
export class DiskGoneError extends ProviderError {}

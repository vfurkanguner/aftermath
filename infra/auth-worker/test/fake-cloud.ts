import { DiskGoneError, ProviderError, type CloudProvider, type CreateSpec } from "../src/cloud/provider.js";

type Op = "create" | "start" | "stop" | "update" | "snapshot" | "deleteSnapshot" | "destroy";

/**
 * A provider in memory, shaped like Hetzner: a host is a volume (kept while asleep) and, while awake,
 * a server; sleeping deletes the server, waking makes a new one (a new id). Every call is recorded;
 * failures on demand.
 */
export const fakeCloud = (o: { billedUnitS?: number } = {}) => {
  const volumes = new Map<string, { hostId: string; spec: CreateSpec; image: string }>();
  /** Servers by id: the host and the image it boots. */
  const servers = new Map<string, { hostId: string; image: string }>();
  const calls: { op: Op; id: string; image?: string }[] = [];
  const failing = new Set<Op>();
  /** The secrets of each start from a backup. */
  const restored: Record<string, string>[] = [];
  let n = 0;
  const check = (op: Op) => {
    if (failing.has(op)) throw new ProviderError(`${op} refused by the provider.`);
  };
  const serverOf = (hostId: string) => [...servers].find(([, s]) => s.hostId === hostId)?.[0];
  const newServer = (hostId: string, image: string) => {
    n += 1;
    const id = `m-${n}`;
    servers.set(id, { hostId, image });
    return id;
  };
  const provider: CloudProvider = {
    name: "fake",
    billedUnitS: o.billedUnitS ?? 1,
    regions: ["fra", "iad"],
    create: async (spec) => {
      check("create");
      const volumeId = `v-${volumes.size + 1}`;
      volumes.set(volumeId, { hostId: spec.hostId, spec, image: spec.image });
      const id = newServer(spec.hostId, spec.image);
      calls.push({ op: "create", id, image: spec.image });
      return { machineId: id, volumeId, publicHost: `${spec.hostId}.cloud.example.test` };
    },
    start: async (host, image, restore) => {
      check("start");
      const gone = ![...volumes.values()].some((v) => v.hostId === host.hostId);
      if (gone && restore === undefined) throw new DiskGoneError("This host's disk is gone.");
      if (restore !== undefined) restored.push(restore.secret);
      if (gone && restore !== undefined) {
        n += 1;
        volumes.set(`v-new-${n}`, { hostId: host.hostId, spec: { hostId: host.hostId, region: host.region, size: host.size, image, env: host.env, secret: restore.secret }, image });
      }
      const id = serverOf(host.hostId) ?? newServer(host.hostId, image);
      calls.push({ op: "start", id, image });
      return { machineId: id, publicHost: `${host.hostId}.cloud.example.test`, ...(gone ? { volumeId: [...volumes].find(([, v]) => v.hostId === host.hostId)![0] } : {}) };
    },
    stop: async (host) => {
      check("stop");
      const id = serverOf(host.hostId);
      if (id !== undefined) servers.delete(id);
      calls.push({ op: "stop", id: id ?? "none" });
      return { machineId: null };
    },
    update: async (host, image, stopped) => {
      check("update");
      const old = serverOf(host.hostId);
      if (old !== undefined) servers.delete(old);
      await stopped();
      const id = newServer(host.hostId, image);
      calls.push({ op: "update", id, image });
      return { machineId: id, publicHost: `${host.hostId}.cloud.example.test` };
    },
    snapshot: async (host) => {
      check("snapshot");
      calls.push({ op: "snapshot", id: host.volumeId });
      return { snapshotId: `snap-${calls.length}` };
    },
    deleteSnapshot: async (snapshotId) => {
      check("deleteSnapshot");
      calls.push({ op: "deleteSnapshot", id: snapshotId });
    },
    serverHostIds: async () => [...new Set([...servers.values()].map((s) => s.hostId))],
    find: async (hostId) => {
      const volume = [...volumes].find(([, v]) => v.hostId === hostId)?.[0] ?? null;
      return { machineId: serverOf(hostId) ?? null, volumeId: volume, publicHost: volume === null ? null : `${hostId}.cloud.example.test` };
    },
    destroy: async (host) => {
      check("destroy");
      for (const [id, s] of servers) if (s.hostId === host.hostId) servers.delete(id);
      for (const [id, v] of volumes) if (v.hostId === host.hostId) volumes.delete(id);
      calls.push({ op: "destroy", id: host.hostId });
    },
  };
  /** The spec the n-th host was created with (its control token is there). */
  const specs = () => [...volumes.values()].map((v) => v.spec);
  return { provider, volumes, servers, calls, failing, specs, restored };
};

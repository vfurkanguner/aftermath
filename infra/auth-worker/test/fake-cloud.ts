import { ProviderError, type CloudProvider, type CreateSpec, type MachineStatus } from "../src/cloud/provider.js";

type Op = "create" | "start" | "stop" | "update" | "snapshot" | "destroy";

/** A provider in memory: machines with a status and an image, every call recorded, failures on demand. */
export const fakeCloud = () => {
  const machines = new Map<string, { status: MachineStatus; image: string; volumeId: string; spec: CreateSpec }>();
  const calls: { op: Op; id: string; image?: string }[] = [];
  const failing = new Set<Op>();
  let n = 0;
  const check = (op: Op) => {
    if (failing.has(op)) throw new ProviderError(`${op} refused by the provider.`);
  };
  const machine = (id: string) => {
    const m = machines.get(id);
    if (m === undefined) throw new ProviderError("no such machine");
    return m;
  };
  const provider: CloudProvider = {
    name: "fake",
    regions: ["fra", "iad"],
    create: async (spec) => {
      check("create");
      n += 1;
      const id = `m-${n}`;
      machines.set(id, { status: "running", image: spec.image, volumeId: `v-${n}`, spec });
      calls.push({ op: "create", id, image: spec.image });
      return { machineId: id, volumeId: `v-${n}`, publicHost: `${spec.hostId}.cloud.example.test` };
    },
    start: async (id, options) => {
      check("start");
      const m = machine(id);
      m.status = "running";
      if (options?.image !== undefined) m.image = options.image;
      calls.push({ op: "start", id, ...(options?.image === undefined ? {} : { image: options.image }) });
    },
    stop: async (id) => {
      check("stop");
      machine(id).status = "stopped";
      calls.push({ op: "stop", id });
    },
    update: async (id, image) => {
      check("update");
      machine(id).image = image;
      calls.push({ op: "update", id, image });
    },
    snapshot: async (volumeId) => {
      check("snapshot");
      calls.push({ op: "snapshot", id: volumeId });
      return { snapshotId: `snap-${calls.length}` };
    },
    destroy: async (id) => {
      check("destroy");
      machines.delete(id);
      calls.push({ op: "destroy", id });
    },
    status: async (id) => machines.get(id)?.status ?? "gone",
  };
  return { provider, machines, calls, failing };
};

import { type IosDevice, SIMULATOR_NAME_MAX, SimulatorActionFailed, type SimulatorOptions, type SimRuntimeOption } from "@aftermath/contracts";
import { iosRuntimeName, iosState, listIos, run, simctlArgs, xcrun } from "./discovery.js";

/*
 * Task 5b (owner ruling 2026-12-01): Aftermath's own simulators. Aftermath lists, boots and
 * streams only devices of its own simctl set (`<dataDir>/simulators`), so it makes them itself:
 * from the installed iOS runtimes and the device types each supports (read only), created and
 * deleted in that set only. Nothing here reads or writes the default set (the owner's).
 */

/** The set's dir below the data dir. */
export const SIM_SET_DIR = "simulators";
const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
/** Control characters (a name is one line of the picker). */
const CONTROL = /[\u0000-\u001f\u007f]/;
const IPHONE_FAMILY = "iPhone";
/** A first `simctl create` in a fresh set also makes the set's own files. */
const CREATE_MS = 120_000;
/** Shutting down a running simulator (its apps first) and deleting its data. */
const SHUTDOWN_MS = 120_000;
const DELETE_MS = 120_000;

interface RuntimeJson {
  readonly runtimes?: ReadonlyArray<{
    readonly identifier: string;
    readonly name?: string;
    readonly version?: string;
    readonly isAvailable?: boolean;
    readonly supportedDeviceTypes?: ReadonlyArray<{ readonly identifier: string; readonly name?: string; readonly productFamily?: string }>;
  }>;
}

/** The installed, available iOS runtimes (newest first) with their device types, and the default. */
export const simulatorOptions = async (set: string): Promise<SimulatorOptions> => {
  // `list runtimes` reads no device; it still names Aftermath's set, like every simctl call.
  const out = await run(xcrun(), simctlArgs(set, ["list", "-j", "runtimes"]));
  let parsed: RuntimeJson = {};
  if (out.ok) {
    try {
      parsed = JSON.parse(out.stdout) as RuntimeJson;
    } catch {
      parsed = {};
    }
  }
  const runtimes: SimRuntimeOption[] = (parsed.runtimes ?? [])
    .filter((r) => r.isAvailable !== false && iosRuntimeName(r.identifier) !== null)
    .map((r) => ({
      identifier: r.identifier,
      name: r.name ?? iosRuntimeName(r.identifier) ?? r.identifier,
      version: r.version ?? "",
      deviceTypes: (r.supportedDeviceTypes ?? []).map((t) => ({ identifier: t.identifier, name: t.name ?? t.identifier, family: t.productFamily ?? "" })),
    }))
    .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
  // The newest iPhone (simctl lists a runtime's types newest first) on the newest runtime with one.
  let defaultChoice: SimulatorOptions["defaultChoice"] = null;
  for (const r of runtimes) {
    const iphone = r.deviceTypes.find((t) => t.family === IPHONE_FAMILY);
    if (iphone !== undefined) {
      defaultChoice = { runtime: r.identifier, deviceType: iphone.identifier };
      break;
    }
  }
  return { runtimes, defaultChoice };
};

const validName = (name: string): boolean =>
  name.trim().length > 0 && [...name].length <= SIMULATOR_NAME_MAX && !CONTROL.test(name) && !name.startsWith("-");

/** `name`, or `name 2`, `name 3`, … when a simulator of the set already has it (rows stay tellable apart). */
const uniqueName = (name: string, taken: ReadonlySet<string>): string => {
  const base = name.trim();
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = ` ${n}`;
    const candidate = `${[...base].slice(0, SIMULATOR_NAME_MAX - suffix.length).join("")}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
};

/** Creates in flight per set: one at a time, so two creates of one name cannot both pick it. */
const creating = new Map<string, Promise<unknown>>();

/** Creates a shut-down simulator in Aftermath's set, of an installed runtime and a type it supports. */
export const createSimulator = (set: string, req: { readonly runtime: string; readonly deviceType: string; readonly name: string }): Promise<IosDevice> => {
  const previous = creating.get(set) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => createNow(set, req));
  creating.set(set, next);
  void next.catch(() => undefined).then(() => {
    if (creating.get(set) === next) creating.delete(set);
  });
  return next;
};

/** The create itself (serialised per set by `createSimulator`): the name is picked and used under it. */
const createNow = async (set: string, req: { readonly runtime: string; readonly deviceType: string; readonly name: string }): Promise<IosDevice> => {
  if (!validName(req.name)) throw new SimulatorActionFailed({ reason: "invalid" });
  const { runtimes } = await simulatorOptions(set);
  const runtime = runtimes.find((r) => r.identifier === req.runtime);
  if (runtime === undefined || !runtime.deviceTypes.some((t) => t.identifier === req.deviceType)) throw new SimulatorActionFailed({ reason: "invalid" });
  const name = uniqueName(req.name, new Set((await listIos(set)).map((d) => d.name)));
  const out = await run(xcrun(), simctlArgs(set, ["create", name, req.deviceType, req.runtime]), CREATE_MS);
  const udid = out.stdout.trim();
  if (!out.ok || !UDID.test(udid)) throw new SimulatorActionFailed({ reason: "failed" });
  const listed = (await listIos(set)).find((d) => d.udid === udid);
  return listed ?? { udid, name, runtime: iosRuntimeName(req.runtime) ?? runtime.name, state: "shutdown" };
};

/** Deletes a simulator of Aftermath's set, shutting it down first when it is not shut down. */
export const deleteSimulator = async (set: string, udid: string): Promise<void> => {
  // A UDID only: never `all` or `unavailable`, which simctl reads as every device of the set.
  if (!UDID.test(udid)) throw new SimulatorActionFailed({ reason: "not-found" });
  const state = await iosState(set, udid);
  if (state === "missing") throw new SimulatorActionFailed({ reason: "not-found" });
  if (state !== "shutdown") {
    const down = await run(xcrun(), simctlArgs(set, ["shutdown", udid]), SHUTDOWN_MS);
    if (!down.ok && !/current state: Shutdown/i.test(down.stderr)) throw new SimulatorActionFailed({ reason: "failed" });
  }
  const gone = await run(xcrun(), simctlArgs(set, ["delete", udid]), DELETE_MS);
  if (!gone.ok) throw new SimulatorActionFailed({ reason: "failed" });
};

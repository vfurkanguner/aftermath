import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { columnPlacementOf, defaultProjectPlacement, hasOwnColumnPlacement, type MachineCapabilities, NotFound } from "@aftermath/contracts";
import { Effect, Layer, ManagedRuntime, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import type { CapabilitiesProbe } from "./capabilities.js";
import { makeMachinesService } from "./machines-service.js";

/*
 * AFT-627: a project's runner placement per column (stored, defaulting to this Mac) and this Mac's
 * capabilities in the Machines list.
 */

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const CAPS: MachineCapabilities = {
  os: "darwin",
  arch: "arm64",
  osVersion: "macOS 26.1",
  cpuModel: "Apple M4",
  cores: 10,
  memTotal: 32e9,
  testSlots: { total: 3, free: 3 },
  xcode: "26.1",
  simulators: 2,
  docker: null,
  display: true,
  node: "24.1.0",
  packageManagers: [],
  services: [],
  probedAt: "2026-12-19T00:00:00.000Z",
};

const start = async () => {
  const dir = mkdtempSync(join(tmpdir(), "placement-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = ManagedRuntime.make(dbLayer(dir) as Layer.Layer<SqlClient.SqlClient>);
  closers.push(() => runtime.dispose());
  const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
  await runtime.runPromise(sql`INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', ${join(dir, "p")}, '2026-01-01T00:00:00Z')`);
  let refreshed = 0;
  let probed: MachineCapabilities | undefined;
  const capabilities: CapabilitiesProbe = {
    get: async () => (probed = CAPS),
    refresh: async () => {
      refreshed += 1;
      return (probed = CAPS);
    },
    last: () => probed,
  };
  const service = makeMachinesService({
    sql,
    links: { existing: () => undefined, link: (id) => Effect.fail(new NotFound({ what: "paired-host", id })), watch: () => Stream.empty, forget: () => Effect.void },
    sealer: undefined,
    dataDir: dir,
    self: Effect.succeed({ hostId: null, name: "Studio" }),
    workspace: () => Stream.empty,
    localNetwork: Stream.empty,
    forget: () => Effect.void,
    auth: { machineHostToken: () => Effect.succeed(undefined), directoryMachines: Effect.succeed([]), removeDirectoryMachine: () => Effect.succeed(undefined) },
    cloud: undefined,
    capabilities,
  });
  return { service, refreshed: () => refreshed };
};

describe("project placement", () => {
  test("defaults to this Mac for every column, stores one column at a time, and refuses an unknown project", async () => {
    const { service } = await start();
    expect(await Effect.runPromise(service.placement("p"))).toEqual(defaultProjectPlacement("p"));
    const updated = await Effect.runPromise(service.setPlacement("p", "test", { scope: "any", machineIds: ["dropped"], os: ["linux", "darwin", "linux"], needs: ["docker"] }));
    expect(updated.test).toEqual({ scope: "any", machineIds: [], os: ["linux", "darwin"], needs: ["docker"] });
    expect(updated.implement).toEqual(defaultProjectPlacement("p").implement);
    expect(await Effect.runPromise(service.placement("p"))).toEqual(updated);
    const chosen = await Effect.runPromise(service.setPlacement("p", "review", { scope: "chosen", machineIds: ["box", "box"], os: [], needs: [] }));
    expect(chosen.review.machineIds).toEqual(["box"]);
    expect(chosen.test).toEqual(updated.test);
    const missing = await Effect.runPromise(Effect.flip(service.placement("nope")));
    expect(missing).toBeInstanceOf(NotFound);
  });

  test("setColumnPlacement maps built-in stage ids and stores/clears custom column overrides", async () => {
    const { service } = await start();
    // Built-in `in_progress` maps to `implement` stage placement.
    const builtIn = await Effect.runPromise(
      service.setColumnPlacement("p", "in_progress", { scope: "chosen", machineIds: ["m1", "m1"], os: [], needs: [] }),
    );
    expect(builtIn.implement).toEqual({ scope: "chosen", machineIds: ["m1"], os: [], needs: [] });
    expect(builtIn.columns).toBeUndefined();

    // Custom column id stores an override under `columns`.
    const custom = await Effect.runPromise(
      service.setColumnPlacement("p", "security-review", { scope: "any", machineIds: [], os: ["linux"], needs: ["docker"] }),
    );
    expect(hasOwnColumnPlacement(custom, "security-review")).toBe(true);
    expect(columnPlacementOf(custom, "review", "security-review")).toEqual({
      scope: "any",
      machineIds: [],
      os: ["linux"],
      needs: ["docker"],
    });
    // Another custom column without override falls back to its stage placement.
    expect(columnPlacementOf(custom, "review", "other-review")).toEqual(custom.review);

    // Clearing the custom override with null removes it from `columns`.
    const cleared = await Effect.runPromise(service.setColumnPlacement("p", "security-review", null));
    expect(cleared.columns).toBeUndefined();
    expect(hasOwnColumnPlacement(cleared, "security-review")).toBe(false);
    expect(columnPlacementOf(cleared, "review", "security-review")).toEqual(cleared.review);
  });
});

describe("AFT-629: merge checks placed on their own", () => {
  test("a check's own placement is stored beside the columns and cleared with null; the check then follows Merge", async () => {
    const { service } = await start();
    const linux = { scope: "any", machineIds: ["dropped"], os: ["linux", "linux"], needs: [] } as const;
    const placed = await Effect.runPromise(service.setMergeCheckPlacement("p", " pnpm typecheck ", linux));
    expect(placed.mergeChecks).toEqual({ "pnpm typecheck": { scope: "any", machineIds: [], os: ["linux"], needs: [] } });
    // A column's change keeps the checks' placements.
    const merge = await Effect.runPromise(service.setPlacement("p", "merge", { scope: "this-mac", machineIds: [], os: [], needs: ["xcode"] }));
    expect(merge.mergeChecks).toEqual(placed.mergeChecks);
    expect(await Effect.runPromise(service.placement("p"))).toEqual(merge);
    const cleared = await Effect.runPromise(service.setMergeCheckPlacement("p", "pnpm typecheck", null));
    expect(cleared.mergeChecks).toBeUndefined();
    expect(await Effect.runPromise(Effect.flip(service.setMergeCheckPlacement("nope", "x", null)))).toBeInstanceOf(NotFound);
  });

  test("mergeRunnerFor: the default is this Mac without reading machines; a check needing Linux with only this Mac runs nowhere", async () => {
    const { service } = await start();
    expect(await Effect.runPromise(service.mergeRunnerFor("p", "pnpm typecheck"))).toEqual({ kind: "this-mac" });
    await Effect.runPromise(service.snapshot); // this Mac's capabilities probed in the background
    await new Promise((r) => setTimeout(r, 0));
    await Effect.runPromise(service.setMergeCheckPlacement("p", "pnpm typecheck", { scope: "any", machineIds: [], os: ["linux"], needs: [] }));
    const none = await Effect.runPromise(service.mergeRunnerFor("p", "pnpm typecheck"));
    expect(none).toEqual({ kind: "none", why: "Studio: Runs macOS; needs Linux" });
    // Another check still follows the Merge column (this Mac).
    expect(await Effect.runPromise(service.mergeRunnerFor("p", "affected-unit-tests"))).toEqual({ kind: "this-mac" });
    // An unknown project runs its checks here, as before.
    expect(await Effect.runPromise(service.mergeRunnerFor("nope", "x"))).toEqual({ kind: "this-mac" });
  });
});

describe("this Mac's capabilities in the list", () => {
  test("are probed in the background, shown from the next read, and refreshed on request", async () => {
    const { service, refreshed } = await start();
    const first = await Effect.runPromise(service.snapshot);
    expect(first[0]!.capabilities).toBeUndefined();
    await new Promise((r) => setTimeout(r, 0));
    const second = await Effect.runPromise(service.snapshot);
    expect(second[0]!.capabilities).toEqual(CAPS);
    await Effect.runPromise(service.refreshCapabilities("this-mac"));
    expect(refreshed()).toBe(1);
    expect(await Effect.runPromise(Effect.flip(service.refreshCapabilities("unknown-host")))).toBeInstanceOf(NotFound);
  });
});

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isGeneralProject } from "@aftermath/contracts";
import { Effect, Layer, ManagedRuntime } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { dbLayer } from "./client.js";
import * as Projects from "./projects.js";
import { generalDirFor, setGeneralDir } from "../general-dir.js";

const closers: Array<() => unknown> = [];
afterEach(async () => {
  setGeneralDir(null);
  for (const close of closers.splice(0).reverse()) await close();
});

const boot = () => {
  const dir = mkdtempSync(join(tmpdir(), "general-project-"));
  const general = generalDirFor(dir);
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  closers.push(() => rmSync(general, { recursive: true, force: true }));
  setGeneralDir(general);
  const runtime = ManagedRuntime.make(dbLayer(dir) as Layer.Layer<SqlClient.SqlClient>);
  closers.push(() => runtime.dispose());
  return { dir, general, runtime };
};

describe("0092 general project (project-free daily chats)", () => {
  test("does not create a general row on boot; ensureGeneral lazily creates one and Projects.list() hides it by default", async () => {
    const { dir, general, runtime } = boot();
    expect(await runtime.runPromise(Projects.list())).toEqual([]);
    expect(await runtime.runPromise(Projects.list({ includeGeneral: true }))).toEqual([]);

    const real = await runtime.runPromise(Projects.insertOrGet({ name: "my-app", path: join(dir, "my-app") }));
    expect(isGeneralProject(real)).toBe(false);

    const g1 = await runtime.runPromise(Projects.ensureGeneral(general));
    expect(isGeneralProject(g1)).toBe(true);
    expect(g1.name).toBe("General");
    expect(existsSync(g1.path)).toBe(true);

    // Calling ensureGeneral again returns the exact same single row (idempotent).
    const g2 = await runtime.runPromise(Projects.ensureGeneral(general));
    expect(g2.id).toBe(g1.id);

    // Default Projects.list() excludes General so git/board/sync callers ignore it.
    const defaultList = await runtime.runPromise(Projects.list());
    expect(defaultList.map((p) => p.id)).toEqual([real.id]);

    // buildWorkspace calls Projects.list({ includeGeneral: true }) and sees both.
    const fullList = await runtime.runPromise(Projects.list({ includeGeneral: true }));
    expect(fullList.map((p) => p.id)).toEqual([real.id, g1.id]);
  });
});

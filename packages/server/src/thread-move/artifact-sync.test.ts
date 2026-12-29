import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CLAUDE_ACCOUNT_ID, type MoveArtifactMark } from "@aftermath/contracts";
import { Context, Effect, Exit, Layer, Option, Scope } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { type ArtifactsShape, makeArtifacts } from "../artifacts/service.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { decodePost, encodeCopy, syncArtifacts } from "./artifact-sync.js";

/** Two machines' artifacts of one thread, brought level over what their routes carry. */

let base: string;
let scope: Scope.Closeable;
beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "artifact-sync-"));
  scope = await Effect.runPromise(Scope.make());
});
afterEach(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void));
  rmSync(base, { recursive: true, force: true });
});

interface Side {
  readonly artifacts: ArtifactsShape;
  readonly projectId: string;
}
const side = async (name: string): Promise<Side> => {
  const dir = mkdtempSync(join(base, name));
  const sql = Context.get(await Effect.runPromise(Layer.buildWithScope(dbLayer(dir), scope)), SqlClient.SqlClient);
  const provide = <A, E>(e: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.runPromise(e.pipe(Effect.provideService(SqlClient.SqlClient, sql)) as Effect.Effect<A>);
  const { id: projectId } = await provide(Projects.insertOrGet({ name: "p", path: dir }));
  await provide(Threads.insert({ id: "t", projectId, title: "t", agent: "claude", model: "m", permissionMode: "ask", accountId: DEFAULT_CLAUDE_ACCOUNT_ID }));
  return { artifacts: makeArtifacts({ dataDir: dir, sql, renders: { grantArtifact: () => "" } }), projectId };
};

/** The calls the last levelling made to the other side. */
const calls: string[] = [];
/** The other side answers no push. */
let pushesFail = false;
const level = async (here: Side, there: Side, was: ReadonlyArray<MoveArtifactMark>) => {
  calls.length = 0;
  const peer = {
    json: async (method: string, path: string, body?: unknown) => {
      calls.push(method);
      const query = new URLSearchParams(path.split("?")[1] ?? "");
      if (method === "GET") {
        const copy = await Effect.runPromise(there.artifacts.copyOf(query.get("artifact")!, Number(query.get("version"))));
        return copy === null ? { status: 404, body: null } : { status: 200, body: JSON.parse(JSON.stringify(await Effect.runPromise(encodeCopy(copy)))) as unknown };
      }
      if (pushesFail) return { status: 503, body: null };
      const given = Option.getOrThrow(decodePost(JSON.parse(JSON.stringify(body))));
      const done = await Effect.runPromiseExit<unknown, unknown>(
        "copy" in given ? there.artifacts.receive(given.copy, { projectId: there.projectId, threadId: "t" }, false) : there.artifacts.setShare(given.id, given.share),
      );
      return { status: Exit.isSuccess(done) ? 204 : 409, body: null };
    },
  };
  const theirs = await Effect.runPromise(there.artifacts.marks("t"));
  return Effect.runPromise(syncArtifacts({ artifacts: here.artifacts, peer, moveId: "m", threadId: "t", projectId: here.projectId, base: was, theirs }));
};
const publish = (s: Side, html: string, artifactId?: string) =>
  Effect.runPromise(s.artifacts.publish({ threadId: "t", projectId: s.projectId, html, title: "Page", ...(artifactId === undefined ? {} : { artifactId }) }));
const pages = async (s: Side, id: string) => {
  const versions = (await Effect.runPromise(s.artifacts.get(id))).versions.map((v) => v.version).sort((a, b) => a - b);
  return Promise.all(versions.map(async (v) => Buffer.from((await Effect.runPromise(s.artifacts.copyOf(id, v)))!.files[0]!.bytes).toString()));
};

test("made on either side, it is on both; level sides ask for nothing", async () => {
  const [mac, host] = [await side("mac"), await side("host")];
  const { id } = await publish(host, "one");
  await publish(host, "two", id);
  const own = (await publish(mac, "mine")).id;
  const was = await level(mac, host, []);
  expect(await pages(mac, id)).toEqual(["one", "two"]);
  expect(await pages(host, own)).toEqual(["mine"]);
  await level(mac, host, was);
  expect(calls).toEqual([]);
});

test("changed on both since: theirs keep their numbers, ours go on top, on both", async () => {
  const [mac, host] = [await side("mac"), await side("host")];
  const { id } = await publish(host, "one");
  let was = await level(mac, host, []);
  await publish(host, "theirs", id);
  await new Promise((r) => setTimeout(r, 5));
  await publish(mac, "ours", id);
  await publish(mac, "ours again", id);
  was = await level(mac, host, was);
  const all = ["one", "theirs", "ours", "ours again"];
  expect(await pages(mac, id)).toEqual(all);
  expect(await pages(host, id)).toEqual(all);
  await level(mac, host, was);
  expect(calls).toEqual([]);
});

test("a conflict whose push fails is not merged again on every look", async () => {
  const [mac, host] = [await side("mac"), await side("host")];
  const { id } = await publish(host, "one");
  let was = await level(mac, host, []);
  await publish(host, "theirs", id);
  await new Promise((r) => setTimeout(r, 5));
  await publish(mac, "ours", id);
  pushesFail = true;
  try {
    for (let i = 0; i < 3; i++) was = await level(mac, host, was);
  } finally {
    pushesFail = false;
  }
  expect(await pages(mac, id)).toEqual(["one", "theirs", "ours"]);
  was = await level(mac, host, was);
  expect(await pages(host, id)).toEqual(["one", "theirs", "ours"]);
  expect(await pages(mac, id)).toEqual(["one", "theirs", "ours"]);
  await level(mac, host, was);
  expect(calls).toEqual([]);
});

test("its link goes along, and ends on both; deleted here, it stays away", async () => {
  const [mac, host] = [await side("mac"), await side("host")];
  const { id } = await publish(host, "one");
  const share = { shareId: "s", url: "https://share.test/s", version: 1, updatedMs: 5, notes: null };
  await Effect.runPromise(host.artifacts.setShare(id, share));
  let was = await level(mac, host, []);
  expect((await Effect.runPromise(mac.artifacts.marks("t")))[0]?.share).toEqual(share);
  await Effect.runPromise(mac.artifacts.setShare(id, null));
  was = await level(mac, host, was);
  expect((await Effect.runPromise(host.artifacts.marks("t")))[0]?.share).toBeNull();
  await Effect.runPromise(mac.artifacts.remove(mac.projectId, id));
  was = await level(mac, host, was);
  await level(mac, host, was);
  expect(await Effect.runPromise(mac.artifacts.marks("t"))).toEqual([]);
});

test("a copy never leaves its folder or takes another project's artifact", async () => {
  const [mac, host] = [await side("mac"), await side("host")];
  const { id } = await publish(host, "one");
  const copy = (await Effect.runPromise(host.artifacts.copyOf(id, 1)))!;
  const place = { projectId: mac.projectId, threadId: "t" };
  for (const path of ["../out.html", "/etc/x", "a//b", "a\\b", "", "."]) {
    expect(Exit.isFailure(await Effect.runPromiseExit(mac.artifacts.receive({ ...copy, files: [{ path, bytes: copy.files[0]!.bytes }] }, place, true)))).toBe(true);
  }
  expect(Exit.isFailure(await Effect.runPromiseExit(mac.artifacts.receive({ ...copy, artifact: { ...copy.artifact, id: "../../x" } }, place, true)))).toBe(true);
  await Effect.runPromise(mac.artifacts.receive(copy, place, true));
  expect(Exit.isFailure(await Effect.runPromiseExit(mac.artifacts.receive(copy, { projectId: "other", threadId: "t" }, true)))).toBe(true);
});

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALLOWED_HOSTS_MAX, REGISTRY_HOSTS } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Settings from "../db/settings.js";
import { allowedHostsKey, hostOfRemote, parseStored, readAllowedHosts, turnAllowedHosts, writeAllowedHosts } from "./allowed-hosts.js";

/** A project's allowed hosts: the stored setting, and the list a turn gets from it. */

const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "allowed-hosts-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const boot = <A, E>(body: Effect.Effect<A, E, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(tempDir())), Effect.scoped));
const repo = (origin?: string): string => {
  const dir = tempDir();
  execFileSync("git", ["init", "-q", dir]);
  if (origin !== undefined) execFileSync("git", ["-C", dir, "remote", "add", "origin", origin]);
  return dir;
};

test("off by default: a turn's network stays open", async () => {
  const path = repo("https://github.com/a/b.git");
  const r = await boot(Effect.all([readAllowedHosts("p1", path), turnAllowedHosts("p1", path)]));
  expect(r[0]).toEqual({ on: false, hosts: [], builtIn: ["github.com", ...REGISTRY_HOSTS] });
  expect(r[1]).toBeUndefined();
});

test("on: the git server, the registries and the owner's hosts, for this project alone", async () => {
  const path = repo("git@git.example.org:a/b.git");
  const r = await boot(
    Effect.gen(function* () {
      yield* writeAllowedHosts("p1", { on: true, value: "API.example.com" });
      yield* writeAllowedHosts("p1", { add: "*.example.net" });
      yield* writeAllowedHosts("p1", { add: "api.example.com" });
      return [yield* turnAllowedHosts("p1", path), yield* turnAllowedHosts("p2", path)] as const;
    }),
  );
  expect(r[0]).toEqual(["git.example.org", ...REGISTRY_HOSTS, "api.example.com", "*.example.net"]);
  expect(r[1]).toBeUndefined();
});

test("turning it off keeps the hosts; off and empty leaves no row", async () => {
  const r = await boot(
    Effect.gen(function* () {
      yield* writeAllowedHosts("p1", { on: true, value: "a.dev" });
      const off = yield* writeAllowedHosts("p1", { on: false });
      const open = yield* turnAllowedHosts("p1", repo());
      yield* writeAllowedHosts("p1", { value: "" });
      return { off, open, row: yield* Settings.get(allowedHostsKey("p1")) };
    }),
  );
  expect(r.off).toEqual({ on: false, hosts: ["a.dev"] });
  expect(r.open).toBeUndefined();
  expect(Option.isNone(r.row)).toBe(true);
});

test("a host that is none, or one too many, is refused and nothing is written", async () => {
  const full = Array.from({ length: ALLOWED_HOSTS_MAX }, (_, i) => `h${i}.dev`);
  const r = await boot(
    Effect.gen(function* () {
      yield* writeAllowedHosts("p1", { on: true, value: full.join(" ") });
      const wildcard = yield* writeAllowedHosts("p1", { on: false, value: "*" }).pipe(Effect.flip);
      const url = yield* writeAllowedHosts("p1", { add: "https://a.dev" }).pipe(Effect.flip);
      const over = yield* writeAllowedHosts("p1", { add: "one-more.dev" }).pipe(Effect.flip);
      return { refusals: [wildcard, url, over], after: yield* readAllowedHosts("p1", repo()) };
    }),
  );
  for (const refusal of r.refusals) expect(refusal).toMatchObject({ _tag: "CardInvalid", reason: "allowed-hosts" });
  expect(r.after).toEqual({ on: true, hosts: full, builtIn: REGISTRY_HOSTS });
});

test("a row that cannot be read never opens the network", () => {
  for (const raw of ["", "{", "null", "[]", '{"on":"no","hosts":[]}', '{"on":false}']) expect(parseStored(raw)).toEqual({ on: true, hosts: [] });
  expect(parseStored('{"on":true,"hosts":["*","a.dev",3]}')).toEqual({ on: true, hosts: ["a.dev"] });
});

test.each([
  ["https://github.com/a/b.git", "github.com"],
  ["https://user:token@GitLab.example.com:8443/a/b", "gitlab.example.com"],
  ["ssh://git@github.com:22/a/b", "github.com"],
  ["git@github.com:a/b.git", "github.com"],
  ["work-alias:a/b.git", null],
  ["/srv/git/b.git", null],
  ["file:///srv/git/b.git", null],
  ["https://*/x", null],
  [null, null],
])("the git server of %s", (url, host) => {
  expect(hostOfRemote(url)).toBe(host);
});

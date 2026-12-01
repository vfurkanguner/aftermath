import { createInterface } from "node:readline";
import { BONJOUR_TXT_VERSION } from "@aftermath/contracts";
import { Effect, Queue, type Scope, Stream } from "effect";
import { startDnsSd } from "./dns-sd.js";

/*
 * Discovery through macOS's own mDNSResponder (`dns-sd`, owner 2026-12-01; the spec's fallback).
 * The host advertises `_aftermath._tcp` with a TXT record of exactly `v=1` and `id=<hostId>`: no
 * account, no key. The daemon publishes the service under the Mac's own host name, so Aftermath
 * never publishes a host (A/AAAA) record and can never make the Mac rename itself. The advert lives
 * in a scope: closing it ends the registering `dns-sd`, and the daemon sends the goodbye. A server
 * that dies (SIGKILL included) ends it too (see `dns-sd.ts`). Browsing is query-only (`-B`, `-L`).
 */

export interface DiscoveredHost {
  readonly name: string;
  readonly hostId: string;
  readonly port: number;
  /** The target host (`<LocalHostName>.local.`); the client resolves it. */
  readonly target: string;
}

const SERVICE_TYPE = /^_[A-Za-z0-9-]{1,63}\._(tcp|udp)$/;
const DOMAIN = "local";
/** How long On waits for the daemon's "registered" line before going on regardless. */
const REGISTER_WAIT_MS = 3_000;
const REGISTERED = /Name now registered and active/;
/** `-B`: `<time>  Add|Rmv  <flags> <if> <domain> <type> <instance name>`. */
const BROWSE_LINE = /^\S+\s+(Add|Rmv)\s+\d+\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/;
/** `-L`: `<time>  <name> can be reached at <target>:<port> (interface n)`. */
const REACHED = /can be reached at (\S+):(\d+) /;
const LOOKUP_WAIT_MS = 3_000;

const assertType = (type: string): void => {
  if (!SERVICE_TYPE.test(type)) throw new Error("not a DNS-SD service type");
};

/** Advertises until the scope closes; the daemon withdraws it when the registering `dns-sd` ends. */
export const advertise = (opts: {
  readonly type: string;
  readonly name: string;
  readonly port: number;
  readonly txt: { readonly v: string; readonly id: string };
}): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    assertType(opts.type);
    const proc = yield* Effect.acquireRelease(
      Effect.sync(() =>
        startDnsSd(["-R", opts.name, opts.type, DOMAIN, String(opts.port), `v=${opts.txt.v}`, `id=${opts.txt.id}`]),
      ),
      (p) => Effect.promise(() => p.release()),
    );
    // Discovery takes ≤ 3 s: On returns once the daemon says the name is live (or after the wait).
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          const out = proc.child.stdout;
          if (out === null) return resolve();
          const lines = createInterface({ input: out });
          const done = () => {
            clearTimeout(timer);
            lines.off("line", onLine);
            resolve();
          };
          const onLine = (line: string) => {
            if (REGISTERED.test(line)) done();
          };
          const timer = setTimeout(done, REGISTER_WAIT_MS);
          lines.on("line", onLine);
          proc.child.once("exit", done);
        }),
    );
  });

/** Resolves one instance (`-L`): its target, port and TXT, or undefined. */
const lookup = (name: string, type: string): Promise<DiscoveredHost | undefined> =>
  new Promise((resolve) => {
    const proc = startDnsSd(["-L", name, type, DOMAIN]);
    const out = proc.child.stdout;
    let reached: { target: string; port: number } | undefined;
    let settled = false;
    const finish = (host: DiscoveredHost | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void proc.release();
      resolve(host);
    };
    const timer = setTimeout(() => finish(undefined), LOOKUP_WAIT_MS);
    if (out === null) return finish(undefined);
    createInterface({ input: out }).on("line", (line) => {
      const at = REACHED.exec(line);
      if (at !== null) {
        reached = { target: at[1]!, port: Number(at[2]) };
        return;
      }
      if (reached === undefined) return;
      const txt = new Map(line.trim().split(/\s+/).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)] as const));
      const id = txt.get("id");
      finish(txt.get("v") === BONJOUR_TXT_VERSION && id !== undefined ? { name, hostId: id, port: reached.port, target: reached.target } : undefined);
    });
  });

/** The hosts advertising `type` now: a new list on every arrival or departure. */
export const browse = (type: string): Stream.Stream<readonly DiscoveredHost[]> =>
  Stream.callback<readonly DiscoveredHost[]>((queue) =>
    Effect.gen(function* () {
      assertType(type);
      /** Per instance name: on how many interfaces it is up, and what it resolved to. */
      const up = new Map<string, number>();
      const hosts = new Map<string, DiscoveredHost>();
      const emit = () => Queue.offerUnsafe(queue, [...hosts.values()]);
      const proc = yield* Effect.acquireRelease(
        Effect.sync(() => startDnsSd(["-B", type, DOMAIN])),
        (p) => Effect.promise(() => p.release()),
      );
      emit();
      const out = proc.child.stdout;
      if (out === null) return;
      createInterface({ input: out }).on("line", (line) => {
        const m = BROWSE_LINE.exec(line);
        if (m === null) return;
        const name = m[5]!;
        const count = up.get(name) ?? 0;
        if (m[1] === "Add") {
          up.set(name, count + 1);
          if (count > 0) return;
          void lookup(name, type).then((host) => {
            if (host === undefined || !up.has(name)) return;
            hosts.set(name, host);
            emit();
          });
          return;
        }
        if (count <= 1) {
          up.delete(name);
          if (hosts.delete(name)) emit();
        } else up.set(name, count - 1);
      });
    }),
  );

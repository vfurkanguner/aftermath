import { createInterface } from "node:readline";
import { BONJOUR_NAME_MAX_BYTES, BONJOUR_TXT_VERSION, REMOTE_ADVERT_WAIT_MS, REMOTE_DISCOVERY_MS } from "@aftermath/contracts";
import { Data, Effect, Queue, type Scope, Stream } from "effect";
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
const REGISTERED = /Name now registered and active/;
/**
 * `-B`: `<time>  Add|Rmv  <flags> <if> <domain> <type> <instance name>`. `dns-sd` prints the time as
 * `%2d:…` in local time, so before 10:00 the line starts with a space.
 */
const BROWSE_LINE = /^\s*\S+\s+(Add|Rmv)\s+\d+\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/;
/** `-L`: `<time>  <name> can be reached at <target>:<port> (interface n)`. */
const REACHED = /can be reached at (\S+):(\d+) /;
const log = (line: string) => console.error(`[remote] ${line}`);

const assertType = (type: string): void => {
  if (!SERVICE_TYPE.test(type)) throw new Error("not a DNS-SD service type");
};

export class AdvertFailed extends Data.TaggedError("AdvertFailed")<{ readonly reason: "exited" | "timeout" }> {}

/** A live advert: `lost` resolves if its `dns-sd` ends while the scope is still open. */
export interface Advert {
  readonly lost: Promise<void>;
}

/**
 * An instance name is one DNS label: at most 63 UTF-8 bytes. Longer names (a long localized
 * Computer Name) are cut at a code-point boundary, so registration never fails on length.
 */
export const instanceName = (name: string): string => {
  let out = "";
  let bytes = 0;
  for (const ch of name) {
    const n = Buffer.byteLength(ch, "utf8");
    if (bytes + n > BONJOUR_NAME_MAX_BYTES) break;
    out += ch;
    bytes += n;
  }
  return out;
};

/**
 * Advertises until the scope closes; the daemon withdraws it when the registering `dns-sd` ends.
 * Fails (`AdvertFailed`) when `dns-sd` ends before the daemon says the name is live, or the daemon
 * has not said so within `REMOTE_ADVERT_WAIT_MS`: a host that is not discoverable never reports On.
 */
export const advertise = (opts: {
  readonly type: string;
  readonly name: string;
  readonly port: number;
  readonly txt: { readonly v: string; readonly id: string };
}): Effect.Effect<Advert, AdvertFailed, Scope.Scope> =>
  Effect.gen(function* () {
    assertType(opts.type);
    let released = false;
    const proc = yield* Effect.acquireRelease(
      Effect.sync(() =>
        startDnsSd(["-R", instanceName(opts.name), opts.type, DOMAIN, String(opts.port), `v=${opts.txt.v}`, `id=${opts.txt.id}`]),
      ),
      (p) =>
        Effect.promise(() => {
          released = true;
          return p.release();
        }),
    );
    const outcome = yield* Effect.promise(
      () =>
        new Promise<"registered" | "exited" | "timeout">((resolve) => {
          const out = proc.child.stdout;
          if (out === null) return resolve("exited");
          const lines = createInterface({ input: out });
          const done = (result: "registered" | "exited" | "timeout") => {
            clearTimeout(timer);
            lines.off("line", onLine);
            resolve(result);
          };
          const onLine = (line: string) => {
            if (REGISTERED.test(line)) done("registered");
          };
          const timer = setTimeout(() => done("timeout"), REMOTE_ADVERT_WAIT_MS);
          lines.on("line", onLine);
          void proc.exited.then(() => done("exited"));
        }),
    );
    if (outcome !== "registered") {
      log(`the advert could not be registered (${outcome})`);
      return yield* new AdvertFailed({ reason: outcome });
    }
    return { lost: proc.exited.then(() => (released ? new Promise<void>(() => undefined) : undefined)) };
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
    const timer = setTimeout(() => finish(undefined), REMOTE_DISCOVERY_MS);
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

import { BONJOUR_TXT_VERSION } from "@aftermath/contracts";
import { Bonjour, type Service } from "bonjour-service";
import { Effect, Queue, type Scope, Stream } from "effect";

/*
 * Discovery (remote-access spec, "Calls made": Bonjour via `bonjour-service`). The host advertises
 * `_aftermath._tcp` with a TXT record of exactly `v=1` and `id=<hostId>`: no account, no key. The
 * advert lives in a scope; closing it sends the goodbye (TTL 0) and closes the multicast socket, so
 * no advert outlives Off, sign-out or quit.
 *
 * `loopbackOnly` (E2E, with `AFTERMATH_TEST_BONJOUR_TYPE`): the multicast socket joins and sends on
 * the loopback interface only, so a test host never reaches the owner's network.
 */

export interface MdnsScope {
  readonly loopbackOnly: boolean;
}

export interface DiscoveredHost {
  readonly name: string;
  readonly hostId: string;
  readonly port: number;
  readonly addresses: readonly string[];
}

/** `_name._tcp` → bonjour-service's `{ type, protocol }`; anything else is a defect (a bad constant). */
const SERVICE_TYPE = /^_([A-Za-z0-9-]{1,63})\._(tcp|udp)$/;
export const parseServiceType = (type: string): { readonly type: string; readonly protocol: "tcp" | "udp" } => {
  const match = SERVICE_TYPE.exec(type);
  if (match === null) throw new Error("not a DNS-SD service type");
  return { type: match[1]!, protocol: match[2] as "tcp" | "udp" };
};

const LOOPBACK = "127.0.0.1";
const ANY = "0.0.0.0";
/** How long Off waits for the goodbye to be sent before closing the socket regardless. */
const GOODBYE_WAIT_MS = 500;

/** multicast-dns's options (bonjour-service passes them through; its typings name the wrong type). */
const mdnsOptions = (scope: MdnsScope) =>
  (scope.loopbackOnly ? { interface: LOOPBACK, bind: ANY } : {}) as unknown as ConstructorParameters<typeof Bonjour>[0];

const log = (line: string) => console.error(`[remote] ${line}`);

const newBonjour = (scope: MdnsScope): Effect.Effect<Bonjour, never, Scope.Scope> =>
  Effect.acquireRelease(
    // A multicast socket error (the port refused, an interface gone) is logged, never thrown.
    Effect.sync(() => new Bonjour(mdnsOptions(scope), (error: unknown) => log(`mdns: ${(error as { code?: string }).code ?? "error"}`))),
    (bonjour) =>
      Effect.callback<void>((resume) => {
        bonjour.destroy(() => resume(Effect.void));
      }),
  );

/** Advertises until the scope closes; the goodbye goes out on close. */
export const advertise = (
  opts: { readonly type: string; readonly name: string; readonly port: number; readonly txt: { readonly v: string; readonly id: string } },
  scope: MdnsScope,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const bonjour = yield* newBonjour(scope);
    const { type, protocol } = parseServiceType(opts.type);
    yield* Effect.acquireRelease(
      Effect.sync(() => bonjour.publish({ name: opts.name, type, protocol, port: opts.port, txt: { v: opts.txt.v, id: opts.txt.id } })),
      () =>
        Effect.callback<void>((resume) => {
          const done = setTimeout(() => resume(Effect.void), GOODBYE_WAIT_MS);
          bonjour.unpublishAll(() => {
            clearTimeout(done);
            resume(Effect.void);
          });
        }),
    );
  });

const hostOf = (service: Service): DiscoveredHost | undefined => {
  const txt = (service.txt ?? {}) as Record<string, unknown>;
  if (txt.v !== BONJOUR_TXT_VERSION || typeof txt.id !== "string") return undefined;
  return { name: service.name, hostId: txt.id, port: service.port, addresses: service.addresses ?? [] };
};

/** The hosts advertising `type` now: a new list on every arrival or departure. */
export const browse = (type: string, scope: MdnsScope): Stream.Stream<readonly DiscoveredHost[]> =>
  Stream.callback<readonly DiscoveredHost[]>((queue) =>
    Effect.gen(function* () {
      const bonjour = yield* newBonjour(scope);
      const parsed = parseServiceType(type);
      const current = new Map<string, DiscoveredHost>();
      const emit = () => Queue.offerUnsafe(queue, [...current.values()]);
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const browser = bonjour.find({ type: parsed.type, protocol: parsed.protocol });
          browser.on("up", (service: Service) => {
            const host = hostOf(service);
            if (host === undefined) return;
            current.set(service.fqdn, host);
            emit();
          });
          browser.on("down", (service: Service) => {
            if (current.delete(service.fqdn)) emit();
          });
          emit();
          return browser;
        }),
        (browser) => Effect.sync(() => browser.stop()),
      );
    }),
  );

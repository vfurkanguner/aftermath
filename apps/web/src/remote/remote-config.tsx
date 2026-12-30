import { accessRemovedCopy, type RemoteLink, REMOTE_WINDOW_RPC_PATH, remoteBasePath, RemoteWindowRpcs } from "@aftermath/contracts";
import { Cause, Duration, Effect, Stream } from "effect";
import { useEffect, useRef, useState } from "react";
import { type CallResult, causeTag, isTransportError, onConnected, reconnectNow } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { type AftermathConfig, rpcClient } from "@/rpc/client";

/*
 * A paired host's window (remote access, Task 7). The preload sets `window.aftermathRemote` to
 * `{ hostId, hostName }` in that window only; its RPC socket and cap URLs then go through this Mac's
 * own server (`/remote/<hostId>/…`, `rpc/client.ts`), which signs them toward the host. A few calls
 * belong to this Mac, not the host: the link's state and the window's dock layout (kept here). They go
 * to `/remote/<hostId>/local` (`RemoteWindowRpcs`) with the window's own token, which is scoped to
 * that host: it never reaches this Mac's `/rpc` or another host (fix round 1, I4). Nothing here
 * ever holds a remote credential.
 */

const RECONNECT_EVERY = Duration.seconds(2);
const CALL_TIMEOUT = Duration.seconds(5);
const DISCONNECTED = { _tag: "Disconnected" } as const;
const DEFECT = { _tag: "Defect" } as const;

export const remoteHost = (): { readonly hostId: string; readonly hostName: string } | undefined =>
  typeof window === "undefined" ? undefined : window.aftermathRemote;
export const isRemoteWindow = (): boolean => remoteHost() !== undefined;

/** This window's own RPCs on this Mac's server (`/remote/<hostId>/local`); undefined outside a host's window. */
const localConfig = (): AftermathConfig | undefined => {
  const config = window.aftermath;
  const host = remoteHost();
  return config === undefined || host === undefined ? undefined : { serverUrl: config.serverUrl, token: config.token, base: remoteBasePath(host.hostId), path: REMOTE_WINDOW_RPC_PATH };
};

const makeWindowClient = (config: AftermathConfig) => rpcClient(config, Effect.void, RemoteWindowRpcs);
export type WindowClient = Effect.Success<ReturnType<typeof makeWindowClient>>;

/** One call on this window's own RPCs (a short-lived socket of its own), answered like `call`. */
export const localCall = <A, E>(f: (client: WindowClient) => Effect.Effect<A, E>): Promise<CallResult<A, E>> => {
  const config = localConfig();
  if (config === undefined) return Promise.resolve({ ok: false, error: DISCONNECTED });
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeWindowClient(config);
        return yield* f(client);
      }),
    ).pipe(
      Effect.timeout(CALL_TIMEOUT),
      Effect.match({
        onSuccess: (value): CallResult<A, E> => ({ ok: true, value }),
        onFailure: (error): CallResult<A, E> => (isTransportError(error) || (error as { _tag?: string })._tag === "TimeoutError" ? { ok: false, error: DISCONNECTED } : { ok: false, error: error as E }),
      }),
      Effect.catchCause((cause) => {
        console.warn("[aftermath] local call defect:", causeTag(cause));
        return Effect.succeed<CallResult<A, E>>({ ok: false, error: DEFECT });
      }),
    ),
  );
};

/** Runs `run` on a socket to this Mac's own server for as long as it lives, again every 2 s after a drop. Returns a disposer. */
export const watchLocal = (run: (client: WindowClient) => Effect.Effect<unknown, unknown>): (() => void) => {
  const config = localConfig();
  if (config === undefined) return () => {};
  const fiber = Effect.runFork(
    Effect.gen(function* () {
      for (;;) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* makeWindowClient(config);
            yield* run(client);
          }),
        ).pipe(Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.void)));
        yield* Effect.sleep(RECONNECT_EVERY);
      }
    }),
  );
  return () => {
    fiber.interruptUnsafe();
  };
};

/** The link to this window's host, as this Mac's server reports it; null outside a host's window or before the first value. */
export function useRemoteLink(): RemoteLink | null {
  const [link, setLink] = useState<RemoteLink | null>(null);
  useEffect(() => {
    const host = remoteHost();
    if (host === undefined) return;
    return watchLocal((client) =>
      client.WatchLink({}).pipe(
        Stream.runForEach((v) =>
          Effect.sync(() => {
            setLink(v);
            if (v.state === "online") reconnectNow();
          }),
        ),
      ),
    );
  }, []);
  return link;
}

/**
 * Whether this window's caller is the host's owner: always on this Mac's own window; in a host's
 * window, what the host's `WatchRemoteSelf` says (false until it has said it). Owner-only surfaces
 * (agent import's "From terminal") are left out for a paired non-owner, whose calls would be refused.
 */
export function useIsHostOwner(): boolean {
  return useHostOwner() === true;
}

/** `useIsHostOwner`, with null while a host's window has not heard `WatchRemoteSelf` yet. */
export function useHostOwner(): boolean | null {
  return useHostSelf()?.isOwner ?? null;
}

/** Who this window's caller is on the host (`accountId` null: this Mac's own window); null while a host's window has not heard it yet. */
export function useHostSelf(): { readonly accountId: string | null; readonly isOwner: boolean } | null {
  const [self, setSelf] = useState<{ readonly accountId: string | null; readonly isOwner: boolean } | null>(() => (isRemoteWindow() ? null : { accountId: null, isOwner: true }));
  useEffect(() => {
    if (!isRemoteWindow()) return;
    return onConnected((client) =>
      client.WatchRemoteSelf({}).pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type === "self") setSelf({ accountId: event.accountId, isOwner: event.isOwner });
          }),
        ),
      ),
    );
  }, []);
  return self;
}

/**
 * `Access to {project} was removed`: the host's owner took a project away from this account
 * (`WatchRemoteSelf`'s `access-changed`). The name is the one this window last saw for it (the host no
 * longer lists it). Null when nothing was removed, or after `dismiss`.
 */
export function useAccessRemoved(): { readonly message: string | null; readonly dismiss: () => void } {
  const workspace = useWorkspace();
  const names = useRef(new Map<string, string>());
  for (const p of workspace?.projects ?? []) names.current.set(p.project.id, p.project.name);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    if (!isRemoteWindow()) return;
    return onConnected((client) =>
      client.WatchRemoteSelf({}).pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type !== "access-changed" || event.removed.length === 0) return;
            const project = event.removed.map((id) => names.current.get(id) ?? id).join(", ");
            setMessage(accessRemovedCopy(project));
          }),
        ),
      ),
    );
  }, []);
  return { message, dismiss: () => setMessage(null) };
}

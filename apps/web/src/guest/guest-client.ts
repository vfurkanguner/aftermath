import { GUEST_CLAIM_PATH, GUEST_RPC_PATH, type GuestChat } from "@aftermath/contracts";

/*
 * The guest's side of a guest link (`packages/server/src/remote/guest-route.ts`): claims the link
 * for this browser, reads the chat every few seconds, and proposes messages. A Mac that does not
 * answer (asleep, off the network) is waited for; only the host's own refusal ends the page.
 */

const POLL_MS = 3_000;
const REQUEST_TIMEOUT_MS = 15_000;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;

export type GuestEnd = "expired" | "other-browser";
export interface GuestState {
  readonly chat: GuestChat | null;
  /** The link's end, once there is one: nothing more is asked. */
  readonly ended: GuestEnd | null;
  /** The last request found no host: it is tried again. */
  readonly offline: boolean;
}

/** Why a proposal did not go; `offline` when the host did not answer. */
export type ProposeFailure = "empty" | "too-long" | "too-many" | "offline" | "ended";

/** The host refused the link itself. Every other failure is worth another try. */
class LinkEnded extends Error {}
/** The RPC answered with a failure of its own. */
class RpcFailed extends Error {
  constructor(readonly error: { readonly _tag?: string; readonly reason?: string }) {
    super("rpc");
  }
}

type Exit = { readonly _tag: "Success"; readonly value: unknown } | { readonly _tag: "Failure"; readonly cause: unknown };

/** The value of an RPC's JSON answer, or its typed failure thrown. */
export const exitValue = (body: unknown): unknown => {
  const messages = (Array.isArray(body) ? body : [body]) as ReadonlyArray<{ readonly _tag?: string; readonly exit?: Exit } | null>;
  const exit = messages.find((m) => m?._tag === "Exit")?.exit;
  if (exit?._tag === "Success") return exit.value;
  const cause = exit?._tag === "Failure" ? exit.cause : undefined;
  const reasons = (Array.isArray(cause) ? cause : [cause]) as ReadonlyArray<{ readonly error?: { readonly _tag?: string; readonly reason?: string } } | undefined>;
  throw new RpcFailed(reasons.find((r) => r?.error !== undefined)?.error ?? {});
};

export interface GuestSession {
  readonly get: () => GuestState;
  readonly subscribe: (listener: () => void) => () => void;
  /** Null once the host holds it for the owner. */
  readonly propose: (text: string) => Promise<ProposeFailure | null>;
  readonly start: () => () => void;
}

export const makeGuestSession = (token: string, doFetch: typeof fetch = (...args) => fetch(...args)): GuestSession => {
  let state: GuestState = { chat: null, ended: null, offline: false };
  let linkId: string | null = null;
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asking: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const set = (next: Partial<GuestState>): void => {
    state = { ...state, ...next };
    for (const l of listeners) l();
  };

  const post = (path: string, body: unknown): Promise<Response> =>
    doFetch(path, { method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin", body: JSON.stringify(body), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

  const claim = async (): Promise<string> => {
    const r = await post(GUEST_CLAIM_PATH, { token });
    if (r.status === HTTP_CONFLICT) {
      set({ ended: "other-browser" });
      throw new LinkEnded();
    }
    if (r.status === HTTP_NOT_FOUND) throw new LinkEnded();
    if (!r.ok) throw new Error("claim");
    return ((await r.json()) as { linkId: string }).linkId;
  };

  const call = async (tag: string, payload: unknown): Promise<unknown> => {
    linkId ??= await claim();
    const r = await post(`${GUEST_RPC_PATH}?link=${encodeURIComponent(linkId)}`, { _tag: "Request", id: String(++seq), tag, payload, headers: [] });
    if (r.status === HTTP_NOT_FOUND) throw new LinkEnded();
    if (!r.ok) throw new Error("rpc");
    return exitValue(await r.json());
  };

  /** `NotFound`: the chat went, or the link ended between the gate and the answer. */
  const isEnd = (error: unknown): boolean => error instanceof LinkEnded || (error instanceof RpcFailed && error.error._tag === "NotFound");

  const read = async (): Promise<void> => {
    try {
      const chat = (await call("GuestReadChat", {})) as GuestChat;
      set({ chat, offline: false });
    } catch (error) {
      if (isEnd(error)) set({ ended: state.ended ?? "expired", offline: false });
      else if (!state.offline) set({ offline: true });
    }
  };
  /** One read at a time; a second caller waits for the one under way. */
  const refresh = (): Promise<void> => {
    asking ??= read().finally(() => {
      asking = null;
    });
    return asking;
  };

  return {
    get: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    propose: async (text) => {
      if (text.trim() === "") return "empty";
      try {
        await call("GuestProposeMessage", { text });
      } catch (error) {
        const reason = error instanceof RpcFailed ? error.error.reason : undefined;
        if (reason === "empty" || reason === "too-long" || reason === "too-many") return reason;
        if (!isEnd(error)) return "offline";
        set({ ended: state.ended ?? "expired" });
        return "ended";
      }
      // One under way was asked before the message: it would not show it.
      await asking;
      await refresh();
      return null;
    },
    start: () => {
      let live = true;
      const next = (): void => {
        clearTimeout(timer);
        if (live && state.ended === null && !document.hidden) timer = setTimeout(tick, POLL_MS);
      };
      const tick = (): void => void refresh().then(next);
      // A hidden tab asks nothing; back in sight it is up to date at once.
      const seen = (): void => {
        if (!document.hidden && state.ended === null) tick();
        else clearTimeout(timer);
      };
      document.addEventListener("visibilitychange", seen);
      tick();
      return () => {
        live = false;
        clearTimeout(timer);
        document.removeEventListener("visibilitychange", seen);
      };
    },
  };
};

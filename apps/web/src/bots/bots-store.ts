import type { Bot, BotFailed } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useSyncExternalStore } from "react";
import { call, onConnected } from "@/data/connection";
import { useIsHostOwner } from "@/remote/remote-config";

/* Every bot of this machine as the server says it, or those shared with whoever looks. */

let bots: ReadonlyArray<Bot> = [];
let byThread: ReadonlyMap<string, Bot> = new Map();
const listeners = new Set<() => void>();
const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};
const set = (next: ReadonlyArray<Bot>): void => {
  bots = next;
  byThread = new Map(next.map((b) => [b.threadId, b]));
  for (const l of listeners) l();
};

export const watchBots = (): (() => void) =>
  onConnected((client) => Stream.runForEach(client.WatchBots({}), (next) => Effect.sync(() => set(next))).pipe(Effect.ignore));

export const useBots = (): ReadonlyArray<Bot> => useSyncExternalStore(subscribe, () => bots);
export const useBotOf = (threadId: string | null | undefined): Bot | undefined => useSyncExternalStore(subscribe, () => (threadId == null ? undefined : byThread.get(threadId)));
export const useBot = (botId: string | undefined): Bot | undefined => useSyncExternalStore(subscribe, () => (botId === undefined ? undefined : bots.find((b) => b.id === botId)));
/** The owner has the list, empty too; someone else once a bot is shared with them. */
export const useHasBots = (): boolean => {
  const owner = useIsHostOwner();
  return useBots().length > 0 || owner;
};

/** The conversation whose bot was asked to be edited from elsewhere, until that conversation opens the panel. */
let toEdit: string | null = null;
export const askToEdit = (threadId: string | null): void => {
  toEdit = threadId;
  for (const l of listeners) l();
};
export const useAskedToEdit = (threadId: string | null | undefined): boolean => useSyncExternalStore(subscribe, () => toEdit !== null && toEdit === threadId);

const SAID: Readonly<Record<BotFailed["reason"], string>> = {
  db: "It could not be saved. Try again.",
  "not-found": "This bot is not there any more.",
  invalid: "That could not be read.",
  full: "There is no room for more.",
  busy: "It is working. Try again in a moment.",
  vault: "Keys cannot be kept safe on this machine.",
  github: "GitHub did not answer. Try again.",
};
type Client = Parameters<Parameters<typeof call>[0]>[0];
export type Said<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly why: string };

/** A call about a bot; why it did not work, in words. What it answers shows at once. */
export const askBot = async <A>(f: (c: Client) => Effect.Effect<A, unknown>): Promise<Said<A>> => {
  const r = await call(f as (c: Client) => Effect.Effect<A, BotFailed>);
  if (r.ok) return { ok: true, value: r.value };
  const error = r.error as { readonly reason?: unknown; readonly message?: unknown };
  const said = typeof error.message === "string" ? error.message.trim() : "";
  const reason = typeof error.reason === "string" && error.reason in SAID ? SAID[error.reason as BotFailed["reason"]] : undefined;
  return { ok: false, why: reason === undefined ? "Aftermath's server did not answer. Try again." : said === "" ? reason : said };
};
/** The same for one that answers with the bot. */
export const changeBot = async (f: (c: Client) => Effect.Effect<Bot, unknown>): Promise<string | null> => {
  const r = await askBot(f);
  if (!r.ok) return r.why;
  set(bots.some((b) => b.id === r.value.id) ? bots.map((b) => (b.id === r.value.id ? r.value : b)) : [...bots, r.value]);
  return null;
};
export const timezone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

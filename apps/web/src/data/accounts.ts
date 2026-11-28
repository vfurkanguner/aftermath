import type { Account, AppSettings } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useSyncExternalStore } from "react";
import { onConnected } from "./connection";

/*
 * The accounts list and the app settings (phase 9): one shared `WatchAccounts` and one shared
 * `WatchSettings` subscription, each opened by its first hook user and closed by its last
 * (ref-counted), so the Settings panel, the composer's account picker and the card field read
 * the same snapshot. The server pushes on change only; nothing here polls. A snapshot that
 * repeats an account keeps that account's previous object (structural sharing per id), so a
 * row memoised on it does not re-render.
 */

type Listener = () => void;

interface Shared<T> {
  value: T | null;
  readonly listeners: Set<Listener>;
  dispose: (() => void) | null;
}

/** Same JSON shape: both come from the same decoder, so key order matches. */
const sameShape = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Keeps every unchanged account's previous object; the previous array when nothing changed. */
const shareAccounts = (
  prev: ReadonlyArray<Account> | null,
  next: ReadonlyArray<Account>,
): ReadonlyArray<Account> => {
  if (prev === null) return next;
  const byId = new Map(prev.map((a) => [a.id, a]));
  let changed = prev.length !== next.length;
  const merged = next.map((account, index) => {
    const old = byId.get(account.id);
    const kept = old !== undefined && sameShape(old, account) ? old : account;
    if (kept !== prev[index]) changed = true;
    return kept;
  });
  return changed ? merged : prev;
};

const shareSettings = (prev: AppSettings | null, next: AppSettings): AppSettings =>
  prev !== null && sameShape(prev, next) ? prev : next;

const accounts: Shared<ReadonlyArray<Account>> = { value: null, listeners: new Set(), dispose: null };
const settings: Shared<AppSettings> = { value: null, listeners: new Set(), dispose: null };

/** Diagnostics, counts only: open shared `WatchAccounts` / `WatchSettings` subscriptions. */
export const accountsDiagnostics = (): {
  accounts: { subscriptions: number };
  settings: { subscriptions: number };
} => ({
  accounts: { subscriptions: accounts.dispose === null ? 0 : 1 },
  settings: { subscriptions: settings.dispose === null ? 0 : 1 },
});

const publish = <T>(shared: Shared<T>, value: T): void => {
  if (value === shared.value) return;
  shared.value = value;
  for (const listener of shared.listeners) listener();
};

/** Subscribes `listener`; the first one opens the stream, the last one closes it. */
const subscribeTo =
  <T>(shared: Shared<T>, open: () => () => void) =>
  (listener: Listener): (() => void) => {
    shared.listeners.add(listener);
    if (shared.dispose === null) shared.dispose = open();
    return () => {
      shared.listeners.delete(listener);
      if (shared.listeners.size === 0 && shared.dispose !== null) {
        shared.dispose();
        shared.dispose = null;
        // Nothing keeps it fresh any more: a later mount starts from `null` (loading), never
        // from a list that may have changed while nothing was subscribed.
        shared.value = null;
      }
    };
  };

// A drop keeps the last snapshot (shown as-is until the next emit after reconnecting).
const subscribeAccounts = subscribeTo(accounts, () =>
  onConnected((client) =>
    Stream.runForEach(client.WatchAccounts({}), (next) =>
      Effect.sync(() => publish(accounts, shareAccounts(accounts.value, next))),
    ),
  ),
);

const subscribeSettings = subscribeTo(settings, () =>
  onConnected((client) =>
    Stream.runForEach(client.WatchSettings({}), (next) =>
      Effect.sync(() => publish(settings, shareSettings(settings.value, next))),
    ),
  ),
);

const accountsSnapshot = (): ReadonlyArray<Account> | null => accounts.value;
const settingsSnapshot = (): AppSettings | null => settings.value;

/** Every non-removed account; `null` until the first snapshot arrives. */
export const useAccounts = (): ReadonlyArray<Account> | null =>
  useSyncExternalStore(subscribeAccounts, accountsSnapshot);

/** The app settings; `null` until the first snapshot arrives. */
export const useAppSettings = (): AppSettings | null =>
  useSyncExternalStore(subscribeSettings, settingsSnapshot);

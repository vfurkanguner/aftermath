import type { Account, AppSettings } from "@aftermath/contracts";
import { Effect, Option, Stream } from "effect";
import { useSyncExternalStore } from "react";
import { call, onConnected } from "./connection";
import { refreshAgents } from "./store";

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
/**
 * Guards optimistic `selectAccount` switches against stale in-flight `WatchAccounts` frames:
 * while a `SetDefaultAccount` RPC for `kind` is pending, incoming snapshots preserve the latest
 * optimistically chosen `accountId` until that RPC settles.
 */
const pendingDefaults = new Map<Account["kind"], { readonly accountId: string; readonly seq: number }>();
let pendingDefaultSeq = 0;

const applyPendingDefaults = (list: ReadonlyArray<Account>): ReadonlyArray<Account> => {
  if (pendingDefaults.size === 0) return list;
  let result = list;
  for (const { accountId } of pendingDefaults.values()) result = withDefault(result, accountId);
  return result;
};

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
      Effect.sync(() => {
        const kinds = (list: ReadonlyArray<Account>) => [...new Set(list.map((a) => a.kind))].sort().join();
        // An agent was installed: the model picker offers it from now on.
        if (accounts.value !== null && kinds(accounts.value) !== kinds(next)) void refreshAgents();
        publish(accounts, shareAccounts(accounts.value, applyPendingDefaults(next)));
      }),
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

/**
 * A fresh accounts snapshot now, into the shared one. Link states are read when a `WatchAccounts`
 * subscribes, and the server pushes on account changes only: a linked file replaced on disk is not
 * one. The shared subscription stays open while anything uses it (the composer's account picker,
 * from launch on), so without this the Settings modal showed a link state that was no longer true
 * ("Linked" for a replaced settings.json). The modal asks for one each time it opens. Only while
 * the shared subscription is open: otherwise the next mount starts fresh anyway.
 */
export const refreshAccounts = async (): Promise<void> => {
  const r = await call((client) => client.WatchAccounts({}).pipe(Stream.runHead));
  if (!r.ok || Option.isNone(r.value) || accounts.dispose === null) return;
  publish(accounts, shareAccounts(accounts.value, applyPendingDefaults(r.value.value)));
};

/**
 * `list` with `accountId` as its kind's default (and no other account of that kind); the same
 * array when it already is, or when there is no such account.
 */
export const withDefault = (list: ReadonlyArray<Account>, accountId: string): ReadonlyArray<Account> => {
  const picked = list.find((a) => a.id === accountId);
  if (picked === undefined || picked.isDefault) return list;
  return list.map((a) => (a.kind !== picked.kind || a.isDefault === (a.id === accountId) ? a : { ...a, isDefault: a.id === accountId }));
};

/**
 * The owner picked `accountId` (the composer's account picker, a draft's or a chat's, the new-card
 * sheet's): it becomes its kind's default account, the one global "last selected account"
 * (persisted server-side as `accounts.default.<kind>`, the same value Settings → Accounts'
 * "Default" sets). New chats start on it and the sidebar's Usage chip shows its plan. Already the
 * default: nothing is sent. The shared snapshot takes the pick at once, so quick picks never wait
 * for the server's push; a refusal (a paired device may not change it) reads the server's
 * snapshot again, putting the default back. The pick itself still applies to that chat.
 */
export const selectAccount = (accountId: string): void => {
  const list = accounts.value;
  const account = list?.find((a) => a.id === accountId);
  if (list === null || account === undefined || account.isDefault) return;
  const seq = ++pendingDefaultSeq;
  pendingDefaults.set(account.kind, { accountId, seq });
  publish(accounts, withDefault(list, accountId));
  void call((c) => c.SetDefaultAccount({ kind: account.kind, accountId })).then((r) => {
    if (pendingDefaults.get(account.kind)?.seq === seq) pendingDefaults.delete(account.kind);
    if (!r.ok) void refreshAccounts();
  });
};

/** Every non-removed account; `null` until the first snapshot arrives. */
export const useAccounts = (): ReadonlyArray<Account> | null =>
  useSyncExternalStore(subscribeAccounts, accountsSnapshot);

/** The app settings now (outside React); `null` until the first snapshot arrives. */
export const appSettingsNow = (): AppSettings | null => settingsSnapshot();

/** The app settings; `null` until the first snapshot arrives. */
export const useAppSettings = (): AppSettings | null =>
  useSyncExternalStore(subscribeSettings, settingsSnapshot);

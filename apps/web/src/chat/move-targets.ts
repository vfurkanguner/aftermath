import { type Machine, MOVE_COPY, type SshHost } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import type { IconName } from "@/components/ui/icon";
import { onConnected } from "@/data/connection";
import { cloudOffered, useCloudBilling } from "@/machines/cloud-billing";
import { useCloudFrom } from "@/machines/cloud-promo";
import { isRemoteWindow } from "@/remote/remote-config";
import { blockedBy, groupMachines, wakeable } from "./machine-groups";

/*
 * Where a thread can move, for the two places that offer it: the composer's machine picker and the
 * header's Move. In this Mac's own window: its other machines, SSH hosts not connected yet and cloud
 * hosts; in a host's window: this Mac.
 */

/**
 * Every machine this Mac knows (never a connection: a cloud host is not woken); null until the
 * list arrives, each time the stream starts, so a stale or empty list is never offered as the real one.
 */
export function useMachines(enabled: boolean): ReadonlyArray<Machine> | null {
  const [machines, setMachines] = useState<ReadonlyArray<Machine> | null>(null);
  useEffect(() => {
    if (!enabled) return;
    setMachines(null);
    return onConnected((client) => Stream.runForEach(client.WatchMachines({}), (list) => Effect.sync(() => setMachines(list))).pipe(Effect.ignore));
  }, [enabled]);
  return machines;
}

/**
 * The SSH hosts this Mac's SSH setup knows (`~/.ssh/config`, recent known_hosts names), the list
 * Settings › Machines › SSH hosts reads; null until it arrives. Only while `enabled` (the menu open).
 */
export function useSshHosts(enabled: boolean): ReadonlyArray<SshHost> | null {
  const [hosts, setHosts] = useState<ReadonlyArray<SshHost> | null>(null);
  useEffect(() => {
    if (!enabled) return;
    setHosts(null);
    return onConnected((client) => Stream.runForEach(client.WatchSshHosts({}), (l) => Effect.sync(() => setHosts(l.hosts))).pipe(Effect.ignore));
  }, [enabled]);
  return hosts;
}

/** What the confirm dialog moves a thread to, and what that takes first. */
export type MoveTarget =
  /** A host's window: its thread continues on this Mac. */
  | { readonly how: "here"; readonly name: string }
  /** `alias`: the machine is an SSH host (a sign-in there can fall back to a terminal). */
  | { readonly how: "move" | "wake"; readonly name: string; readonly hostId: string; readonly alias: string | null; readonly cloud?: boolean }
  | { readonly how: "ssh"; readonly name: string; readonly alias: string };

export interface MoveRow {
  readonly value: string;
  readonly label: string;
  readonly icon: IconName;
  /** Its state in a word or two. */
  readonly state: string;
  /** The longer line the composer's picker shows. */
  readonly line: string;
  /** Null: it cannot take the thread now (`state` says why), or there is no cloud host yet. */
  readonly target: MoveTarget | null;
  /** No cloud host yet: the row opens Aftermath Cloud's window, which gets one. */
  readonly setup?: boolean;
  readonly cloud: boolean;
  readonly testId: string;
  readonly data?: Readonly<Record<`data-${string}`, string>>;
}

const COPY = MOVE_COPY.picker;
export const MACHINE_ICON: Record<Machine["kind"], IconName> = { "this-mac": "computer", mac: "monitor", server: "server", cloud: "cloud" };
const SSH_PREFIX = "\u0000ssh:";

/** The rows other than the machine the thread is on. `from`: what Aftermath Cloud costs ("From $20 a month"). */
export const moveRows = (machines: ReadonlyArray<Machine>, sshHosts: ReadonlyArray<SshHost>, from: string | null = null, offered = true): ReadonlyArray<MoveRow> => {
  const { own, cloud, ssh } = groupMachines(machines, sshHosts);
  const aliasOf = (id: string): string | null => sshHosts.find((h) => h.machineId === id)?.alias ?? null;
  const machineRow = (m: Machine, label: string): MoveRow => {
    const base = { value: m.id, label, icon: MACHINE_ICON[m.kind], cloud: m.kind === "cloud", data: { "data-host-id": m.id } };
    const at = { name: label, hostId: m.id, alias: aliasOf(m.id), cloud: m.kind === "cloud" };
    if (wakeable(m)) return { ...base, state: MOVE_COPY.menu.asleep, line: COPY.wake, target: { how: "wake", ...at }, testId: "machine-picker-wake" };
    const blocked = blockedBy(m);
    return { ...base, state: blocked ?? COPY.available, line: blocked ?? (m.kind === "cloud" ? COPY.cloudHint : COPY.available), target: blocked === null ? { how: "move", ...at } : null, testId: "thread-move-to" };
  };
  return [
    ...own.map((m) => machineRow(m, m.name)),
    ...ssh.map(
      (h): MoveRow => ({
        value: `${SSH_PREFIX}${h.alias}`,
        label: h.alias,
        icon: "server",
        state: MOVE_COPY.menu.notConnected,
        line: COPY.sshNotConnected,
        target: { how: "ssh", name: h.alias, alias: h.alias },
        cloud: false,
        testId: "machine-picker-ssh",
        data: { "data-alias": h.alias },
      }),
    ),
    ...(cloud.length === 0 && !offered
      ? []
      : cloud.length === 0
      ? [{ value: "\u0000cloud-setup", label: COPY.cloud, icon: "cloud" as const, state: "Set up", line: from ?? COPY.cloudHint, target: null, setup: true, cloud: true, testId: "machine-picker-cloud-setup" }]
      : cloud.map((m) => machineRow(m, cloud.length === 1 ? COPY.cloud : `${COPY.cloud} · ${m.name}`))),
  ];
};

/** A host's window has one row: its thread can continue on this Mac. */
const HERE_ROWS: ReadonlyArray<MoveRow> = [
  { value: "\u0000continue-here", label: COPY.thisMac, icon: "computer", state: COPY.available, line: COPY.available, target: { how: "here", name: COPY.thisMac }, cloud: false, testId: "thread-move-continue-here" },
];

/** The rows while a menu is `open`; null until this Mac's list arrives. */
export function useMoveRows(open: boolean): ReadonlyArray<MoveRow> | null {
  const remote = isRemoteWindow();
  // Only while open: the stream keeps every paired machine's link up and polls, so an idle
  // composer or header must never hold it (the list arrives at once when a menu opens).
  const machines = useMachines(open && !remote);
  const sshHosts = useSshHosts(open && !remote);
  const from = useCloudFrom(open && !remote);
  const offered = cloudOffered(useCloudBilling(undefined, false, open && !remote));
  if (remote) return HERE_ROWS;
  return machines === null ? null : moveRows(machines, sshHosts ?? [], from, offered);
}

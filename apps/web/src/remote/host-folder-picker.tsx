import { useSyncExternalStore } from "react";
import { lazyComponent } from "@/lib/lazy-component";
import { isRemoteWindow } from "./remote-config";
import type { HostFolderPickerDialogProps } from "./host-folder-picker-dialog";

interface PendingRequest {
  readonly resolve: (path: string | null) => void;
}

let pending: PendingRequest | null = null;
const listeners = new Set<() => void>();
const notify = () => {
  for (const l of listeners) l();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const snapshot = () => pending;

/**
 * Picks a folder on the target machine of this window (AFT-635):
 * - Local window: opens the macOS native folder dialog (`window.aftermathShell.pickFolder`).
 * - Remote host window: opens `<HostFolderPickerHost />` backed by the host's `ListHostDirectory` RPC,
 *   so paths chosen for AddProject, DuplicateBoard, and Sandbox extraWritePaths belong to the host.
 */
export const pickFolderForHost = async (
  opts: {
    readonly isRemote?: () => boolean;
    readonly localPick?: () => Promise<string | null> | undefined;
  } = {},
): Promise<string | null> => {
  const remote = opts.isRemote ? opts.isRemote() : isRemoteWindow();
  if (!remote) {
    const picked = await (opts.localPick ? opts.localPick() : window.aftermathShell?.pickFolder());
    return picked ?? null;
  }
  return new Promise<string | null>((resolve) => {
    if (pending !== null) pending.resolve(null);
    pending = { resolve };
    notify();
  });
};

const finish = (path: string | null) => {
  const current = pending;
  pending = null;
  notify();
  current?.resolve(path);
};

const LazyHostFolderPickerDialog = lazyComponent<HostFolderPickerDialogProps>(() =>
  import("./host-folder-picker-dialog").then((m) => m.HostFolderPickerDialog),
);

/**
 * Modal dialog host mounted once in `App`; lazy-loads the folder picker body only when requested in
 * a remote host window.
 */
export function HostFolderPickerHost() {
  const req = useSyncExternalStore(subscribe, snapshot);
  if (req === null) return null;
  return <LazyHostFolderPickerDialog onFinish={finish} />;
}

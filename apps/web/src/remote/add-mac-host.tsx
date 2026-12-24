import { useSyncExternalStore } from "react";
import { lazyComponent } from "@/lib/lazy-component";

const AddDeviceDialog = lazyComponent(() => import("./add-device-dialog").then((m) => m.AddDeviceDialog));

/*
 * "Add another Mac" opened from outside Settings: a host's window that lost its access asks for it in
 * this Mac's own window (the desktop hands it over as it does an `aftermath://` link).
 */

let open = false;
const listeners = new Set<() => void>();
const set = (next: boolean): void => {
  open = next;
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export const openAddMac = (): void => set(true);

export function AddMacHost() {
  const shown = useSyncExternalStore(subscribe, () => open);
  return shown ? <AddDeviceDialog open initial="mac" onClose={() => set(false)} /> : null;
}

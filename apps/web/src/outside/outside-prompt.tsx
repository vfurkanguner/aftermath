import type { OutsideRequest } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { lazyComponent } from "@/lib/lazy-component";
import { isRemoteWindow } from "@/remote/remote-config";
import { watchArrivals } from "@/automations/arrivals-store";
import { useHasBots, watchBots } from "@/bots/bots-store";
import { useOutside, watchOutside } from "./outside-store";

const LazyApprove = lazyComponent<{ readonly request: OutsideRequest; readonly onLater: () => void }>(() => import("./outside-dialogs").then((m) => m.ApproveOutsideDialog));

/** Mounted once at the app's root: watches the outside agents and asks the owner about one that wants in. */
export function OutsidePrompt() {
  const { requests } = useOutside();
  // Closed without an answer: it waits on (in Settings) until it gives up by itself.
  const [later, setLater] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => (isRemoteWindow() ? undefined : watchOutside()), []);
  // What started a thread from outside shows in every window.
  useEffect(() => watchArrivals(), []);
  const owner = useHasBots();
  useEffect(() => (owner ? watchBots() : undefined), [owner]);
  const request = requests.find((r) => !later.has(r.id));
  return request === undefined ? null : <LazyApprove key={request.id} request={request} onLater={() => setLater((was) => new Set(was).add(request.id))} />;
}

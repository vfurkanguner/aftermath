import { lazyComponent } from "@/lib/lazy-component";
import { isRemoteWindow } from "./remote-config";

const LazyRemoteChromeInner = lazyComponent(() =>
  import("./link-overlay-body").then((m) => m.RemoteChromeInner),
);

/** Mounted once in `App`: renders (and loads its chunk) only in a paired host's window. */
export function RemoteChrome() {
  if (!isRemoteWindow()) return null;
  return <LazyRemoteChromeInner />;
}

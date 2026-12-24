import { isRemoteWindow, useRemoteLink } from "@/remote/remote-config";

/** This window lost Aftermath's own server; it connects again by itself. */
export function ConnectionBanner() {
  const link = useRemoteLink();
  // A host's window whose link is down already says so (`remote/link-bar.tsx`).
  if (isRemoteWindow() && (link === null || link.state !== "online")) return null;
  return (
    <div data-testid="connection-banner" role="alert" className="w-full bg-surface-2 px-4 py-2 text-center text-sm text-danger">
      Disconnected from the Aftermath server — retrying…
    </div>
  );
}

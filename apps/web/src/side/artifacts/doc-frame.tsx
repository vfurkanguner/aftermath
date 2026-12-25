import type { ReactNode } from "react";
import { Spinner } from "@/components/ui/spinner";

/** What a document's view shows until it is read. */
export function DocFrame({ loaded, failed, children }: { loaded: boolean; failed: boolean; children: ReactNode }) {
  if (loaded) return children;
  return failed ? (
    <p role="alert" className="p-8 text-center text-ui-sm text-text-muted">
      Couldn't load this. Reload to try again.
    </p>
  ) : (
    <div role="status" aria-label="Loading" className="flex justify-center p-8 text-text-muted">
      <Spinner />
    </div>
  );
}

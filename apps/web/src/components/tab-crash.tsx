import { type ReactNode, useEffect, useState } from "react";
import { DIAGNOSTICS_ENABLED } from "@/diagnostics-gate";
import { ErrorBoundary } from "./error-boundary";
import { Button } from "./ui/button";
import { Icon } from "./ui/icon";

/** What the owner can send on: the error and where in the app it came from. Copied only when asked. */
export const crashDetails = (scope: string, error: unknown): string =>
  `Aftermath, ${scope}\n${error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error)}`;

/** Diagnostics runs only: `window.dispatchEvent(new CustomEvent("aftermath:crash-tab", { detail: scope }))` breaks that tab. */
const CRASH_EVENT = "aftermath:crash-tab";
function CrashProbe({ scope }: { readonly scope: string }) {
  const [crash, setCrash] = useState(false);
  useEffect(() => {
    const on = (e: Event) => setCrash((e as CustomEvent<unknown>).detail === scope);
    window.addEventListener(CRASH_EVENT, on);
    return () => window.removeEventListener(CRASH_EVENT, on);
  }, [scope]);
  if (crash) throw new Error("Broken on purpose");
  return null;
}

/** One tab's content behind its own error boundary: a failure stays in the tab, the window goes on. */
export function CrashGuard({ scope, note, children }: { readonly scope: string; readonly note: () => string; readonly children: ReactNode }) {
  return (
    <ErrorBoundary scope={scope} fallback={(reset, error) => <TabCrashed note={note()} details={crashDetails(scope, error)} onReload={reset} />}>
      {children}
      {DIAGNOSTICS_ENABLED ? <CrashProbe scope={scope} /> : null}
    </ErrorBoundary>
  );
}

export function TabCrashed({ note, details, onReload }: { readonly note: string; readonly details: string; readonly onReload: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div data-testid="tab-crashed" role="alert" className="flex h-full min-h-0 w-full flex-1 flex-col items-center justify-center bg-bg px-6 text-center">
      <span aria-hidden="true" className="flex size-12 shrink-0 items-center justify-center rounded-xl border border-sidebar-line bg-s3-fill text-text">
        <Icon name="reload" size="lg" />
      </span>
      <h2 className="mt-4.5 text-ui-headline font-semibold text-text">This tab stopped working</h2>
      <p className="mt-1.5 max-w-95 text-ui-row text-text-muted">{note}</p>
      <div className="mt-5.5 flex gap-2">
        <Button type="button" variant="chip" className="h-8.5 px-3.5 text-ui-sm" data-testid="tab-crashed-copy" onClick={() => void navigator.clipboard.writeText(details).then(() => setCopied(true))}>
          {copied ? "Copied" : "Copy details"}
        </Button>
        <Button type="button" variant="primary" className="h-8.5 px-3.5 text-ui-sm" data-testid="tab-crashed-reload" onClick={onReload}>
          Reload tab
        </Button>
      </div>
    </div>
  );
}

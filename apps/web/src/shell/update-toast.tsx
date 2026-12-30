import type { ReleaseUpdateView } from "@aftermath/contracts";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { useAppSettings } from "@/data/accounts";
import { call } from "@/data/connection";
import { DIAGNOSTICS_ENABLED } from "@/diagnostics-gate";
import { cn } from "@/lib/utils";
import { isRemoteWindow } from "@/remote/remote-config";
import { releaseNotesUrl, updateToastView } from "./update-toast-words";

/** The version whose toast the owner put off (Later): the status bar's pill holds it from there. Until the next launch. */
let laterVersion: string | null = null;
const listeners = new Set<() => void>();
const putOff = (version: string): void => {
  laterVersion = version;
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export const useUpdatePutOff = (version: string | undefined): boolean => useSyncExternalStore(subscribe, () => version !== undefined && laterVersion === version);

/** Diagnostics runs only (a dev build has no updates): `window.__aftermathUpdate(view)` shows that state. */
const PREVIEW_GLOBAL = "__aftermathUpdate";
const usePreview = (): ReleaseUpdateView | undefined => {
  const [view, setView] = useState<ReleaseUpdateView | undefined>(undefined);
  useEffect(() => {
    if (!DIAGNOSTICS_ENABLED) return;
    Object.defineProperty(window, PREVIEW_GLOBAL, { value: (next: ReleaseUpdateView | undefined) => setView(next), configurable: true });
    return () => {
      delete (window as unknown as Record<string, unknown>)[PREVIEW_GLOBAL];
    };
  }, []);
  return view;
};

/** A failed update steps aside after this; the status bar's pill still offers it. */
const FAILED_SHOWN_MS = 30_000;

const ACTION = "px-3.5 text-ui-sm";

/** A newer Aftermath on its way in, ready, or failed: bottom right, above the status bar. */
export function UpdateToast({ version: current }: { readonly version: string | undefined }) {
  const preview = usePreview();
  const published = useAppSettings()?.releaseUpdate;
  const view = updateToastView(preview ?? published, current);
  const later = useUpdatePutOff(view?.version);
  const [details, setDetails] = useState(false);
  const failedVersion = view?.kind === "failed" ? view.version : null;
  useEffect(() => {
    if (failedVersion === null || details) return;
    const timer = setTimeout(() => putOff(failedVersion), FAILED_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [failedVersion, details]);
  if (view === null || isRemoteWindow() || (later && view.kind !== "downloading" && view.kind !== "waiting")) return null;
  const install = () => {
    if (view.kind === "by-hand") {
      putOff(view.version);
      window.open(releaseNotesUrl(view.version));
      return;
    }
    putOff("");
    void call((c) => c.InstallReleaseUpdate({}));
  };
  return (
    <section
      data-testid="update-toast"
      data-kind={view.kind}
      role="status"
      aria-label="Update"
      className="fixed right-4 bottom-12 z-50 w-85 rounded-xl border border-sidebar-line bg-surface p-4 shadow-menu"
    >
      <h2 className="text-ui-md font-semibold text-text">{view.title}</h2>
      <p className="mt-0.75 text-ui-base text-text-muted">{view.text}</p>
      {view.kind === "downloading" ? (
        <>
          <Progress aria-label={view.title} value={view.progress?.percent ?? null} tone="neutral" className="mt-3.5 h-1 bg-s3-fill-2 *:bg-text" />
          {view.progress === undefined ? null : (
            <div className="mt-2 flex justify-between text-ui-sm text-text-muted tabular-nums">
              <span>{view.progress.text}</span>
              <span>{view.progress.percent}%</span>
            </div>
          )}
        </>
      ) : null}
      {details && view.kind === "failed" && view.details !== undefined ? (
        <p data-testid="update-toast-details" className="mt-3 max-h-24 overflow-y-auto font-mono text-ui-xs break-words text-text-muted select-text">
          {view.details}
        </p>
      ) : null}
      {view.kind === "ready" || view.kind === "by-hand" || view.kind === "failed" ? (
        <div className="mt-3.5 flex items-center gap-1.5">
          {view.kind === "ready" ? (
            <Button type="button" size="sm" variant="quiet" className={cn(ACTION, "-ml-3")} data-testid="update-toast-notes" onClick={() => window.open(releaseNotesUrl(view.version))}>
              What’s new
            </Button>
          ) : view.details === undefined ? null : (
            <Button type="button" size="sm" variant="quiet" className={cn(ACTION, "-ml-3")} aria-expanded={details} data-testid="update-toast-details-toggle" onClick={() => setDetails(!details)}>
              Details
            </Button>
          )}
          <span className="flex-1" />
          {view.kind === "ready" || view.kind === "by-hand" ? (
            <Button type="button" size="sm" variant="quiet" className={ACTION} data-testid="update-toast-later" onClick={() => putOff(view.version)}>
              Later
            </Button>
          ) : null}
          <Button type="button" size="sm" variant="primary" className={ACTION} data-testid="update-toast-go" onClick={install}>
            {view.kind === "ready" ? "Restart" : view.kind === "by-hand" ? "Download" : "Try again"}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

import { attachmentsDiagnostics } from "./chat/attachments";
import { composerDiagnostics } from "./chat/composer";
import { connectionDiagnostics } from "./data/connection";
import { projectHeadDiagnostics } from "./data/project-head";
import { storeDiagnostics } from "./data/store";
import { threadDiagnostics } from "./data/use-thread";
import { dockDiagnostics } from "./dock/dock-store";
import { grantsDiagnostics } from "./media/grants";

/**
 * Test-only counts of what the renderer holds. Counts, sizes and states only: never an id,
 * a path, a title or text. Read by the E2E perf and leak tests through `__aftermathDiag()`.
 */
export interface RendererDiagnostics {
  threads: { entries: number; live: number };
  connection: { registrations: number; running: number };
  projectHeads: number;
  grants: { cached: number; mounted: number; inFlight: number; listeners: number };
  /** `keptText`/`traySlots` include a failed first send's hand-over not yet taken by its thread. */
  composer: { keptText: number; traySlots: number; objectUrls: number };
  dock: { claimedThreads: number; pendingFocus: number; listeners: number };
  store: { listeners: number };
}

/** The global the probe is installed under. */
const PROBE_GLOBAL = "__aftermathDiag";
/** Set by the preload only in an unpackaged run that asked for diagnostics. */
const ENABLED_GLOBAL = "aftermathDiagnostics";

const read = (): RendererDiagnostics => {
  const store = storeDiagnostics();
  const tray = attachmentsDiagnostics();
  return {
    threads: threadDiagnostics(),
    connection: connectionDiagnostics(),
    projectHeads: projectHeadDiagnostics(),
    grants: grantsDiagnostics(),
    composer: {
      keptText: composerDiagnostics().keptText + store.unsentText,
      traySlots: tray.traySlots + store.unsentAttachments,
      objectUrls: tray.objectUrls,
    },
    dock: dockDiagnostics(),
    store: { listeners: store.listeners },
  };
};

/**
 * Defines a non-enumerable `window.__aftermathDiag()`, only when the desktop said this is a
 * diagnostics run (never in a packaged app). Otherwise a no-op: the global does not exist.
 */
export const installDiagnostics = (): void => {
  const flags = window as unknown as Record<string, unknown>;
  if (flags[ENABLED_GLOBAL] !== true) return;
  Object.defineProperty(window, PROBE_GLOBAL, {
    value: read,
    enumerable: false,
    configurable: false,
    writable: false,
  });
};

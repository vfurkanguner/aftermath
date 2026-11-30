import { DIAGNOSTICS_ENABLED } from "./diagnostics-gate";
import { attachmentsDiagnostics } from "./chat/attachments";
import { highlighterDiagnostics } from "./chat/highlighter-preload";
import { turnRenderDiagnostics } from "./chat/turn";
import { composerDiagnostics } from "./chat/composer";
import { readBoardDiagnostics } from "./data/board-host";
import { accountsDiagnostics } from "./data/accounts";
import { connectionDiagnostics } from "./data/connection";
import { projectHeadDiagnostics } from "./data/project-head";
import { storeDiagnostics } from "./data/store";
import { threadDiagnostics } from "./data/use-thread";
import { dockDiagnostics } from "./dock/dock-store";
import { terminalClientDiagnostics } from "./terminal/terminal-client";
import { sideTerminalHoldsDiagnostics } from "./side/side-terminal-holds";
import { mediaPathsDiagnostics } from "./media/agent-media";
import { grantsDiagnostics } from "./media/grants";
import { usageDiagnostics } from "./data/usage";
import { presenceDiagnostics } from "./shell/presence";
import { spotlightDiagnostics } from "./spotlight/diagnostics";
import { markdownDiagnostics } from "./markdown/diagnostics";
import { type TurnRailDiagnostics, turnRailDiagnostics } from "./chat/turn-rail/diagnostics";

/**
 * Test-only counts of what the renderer holds. Counts, sizes and states only: never an id,
 * a path, a title or text. Read by the E2E perf and leak tests through `__aftermathDiag()`.
 */
export interface RendererDiagnostics {
  threads: {
    entries: number;
    live: number;
    retained: number;
    idle: number;
    idleBytes: number;
    hidden: number;
    hiddenBytes: number;
    hiddenDropped: number;
  };
  connection: { registrations: number; running: number };
  projectHeads: number;
  grants: { cached: number; mounted: number; inFlight: number; listeners: number };
  /** `keptText`/`traySlots` include a failed first send's hand-over not yet taken by its thread. */
  composer: { keptText: number; traySlots: number; objectUrls: number };
  dock: { claimedThreads: number; pendingFocus: number; listeners: number };
  store: { listeners: number };
  /** Render count of each turn, in first-render order. */
  turnRenders: number[];
  highlighter: { languages: number; ready: number };
  /** The settled-text cache of inline media paths (`agent-media.tsx`): entries and approximate bytes. */
  mediaPaths: { entries: number; bytes: number };
  /** The Usage panel's live `WatchUsage` subscriptions and midnight timers (0 or 1 each). */
  usage: { subscriptions: number; timers: number };
  /**
   * The board (phase 6): live `WatchBoard` subscriptions, the board store's listeners, `BoardCard`
   * renders, live toast timers and mounted card drawers.
   */
  board: {
    subscriptions: number;
    listeners: number;
    cardRenders: number;
    /** `cardRenders` by the column the card rendered in (proves a drag re-renders no other column). */
    cardRendersByColumn: Readonly<Record<string, number>>;
    toastTimers: number;
    drawerMounted: number;
  };
  /** Phase 9: the shared `WatchAccounts` / `WatchSettings` subscriptions (0 or 1 each). */
  accounts: { subscriptions: number };
  settings: { subscriptions: number };
  /** The presence reporter's pending debounce timers (0 or 1). */
  presence: { timers: number };
  /** Phase 10: Spotlight's in-flight `Search` requests, live search subscriptions, dropped reveals. */
  spotlight: { inflight: number; subscriptions: number; revealsDropped: number };
  /** Phase 10: mermaid renders since start, and those run while their turn streamed (must be 0). */
  markdown: { mermaidRenders: number; mermaidRendersWhileStreaming: number };
  /** Phase 10: turn-rail subscriptions, in-flow observers, tick renders and mount timings. */
  turnRail: TurnRailDiagnostics;
  /**
   * Side panels: the terminal client's opens not yet landed in a dock panel or a column tab, and
   * the column PTYs held (`HoldTerminal`) while their tab exists.
   */
  terminal: {
    opening: number;
    sideHolds: number;
    /** Terminal output (UTF-16 units) received per terminal id: a held, unseen one gets none. */
    receivedUnits: Readonly<Record<string, number>>;
  };
}

/** The global the probe is installed under. */
const PROBE_GLOBAL = "__aftermathDiag";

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
    turnRenders: turnRenderDiagnostics(),
    highlighter: highlighterDiagnostics(),
    mediaPaths: mediaPathsDiagnostics(),
    usage: usageDiagnostics(),
    board: readBoardDiagnostics(),
    accounts: accountsDiagnostics().accounts,
    settings: accountsDiagnostics().settings,
    presence: presenceDiagnostics(),
    spotlight: spotlightDiagnostics(),
    markdown: markdownDiagnostics(),
    turnRail: turnRailDiagnostics(),
    terminal: {
      opening: terminalClientDiagnostics().opening,
      sideHolds: sideTerminalHoldsDiagnostics().holds,
      receivedUnits: terminalClientDiagnostics().receivedUnits,
    },
  };
};

/**
 * Defines a non-enumerable `window.__aftermathDiag()`, only when the desktop said this is a
 * diagnostics run (never in a packaged app). Otherwise a no-op: the global does not exist. The
 * flag was captured by `diagnostics-gate` before any other app module ran.
 */
export const installDiagnostics = (): void => {
  if (!DIAGNOSTICS_ENABLED) return;
  Object.defineProperty(window, PROBE_GLOBAL, {
    value: read,
    enumerable: false,
    configurable: false,
    writable: false,
  });
};

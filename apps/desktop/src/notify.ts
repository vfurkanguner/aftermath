import {
  SERVER_TO_SHELL,
  type SHELL_TO_SERVER,
  type SERVER_TO_SHELL as ServerToShell,
} from "@aftermath/contracts";
import { Option, Schema } from "effect";
import { app, Notification, type BrowserWindow } from "electron";
import { serverKeepAwake } from "./keep-awake.js";
import { e2eHidden } from "./window.js";

/** Live `Notification` objects kept from GC; past this the oldest is closed. */
export const MAIN_NOTIFICATIONS_MAX = 16;

/** The sink log keeps this many entries; older ones are dropped. */
export const SINK_LOG_MAX = 512;

const decodeShell = Schema.decodeUnknownOption(SERVER_TO_SHELL);

export interface WindowState {
  readonly focused: boolean;
  readonly visible: boolean;
}

/** One entry of the E2E recording sink's log. */
export interface RecordedNotification {
  readonly at: number;
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly silent: boolean;
  closedAt?: number;
}

/** Main-process test hook, present only when `e2eHidden()`: nothing is ever shown on screen. */
export interface NotifySink {
  readonly log: RecordedNotification[];
  click(id: string): void;
  setWindowState(s: WindowState): void;
  live(): number;
}

declare global {
  // eslint-disable-next-line no-var
  var __aftermathNotify: NotifySink | undefined;
}

/** In hidden E2E the window state comes from the sink only, never from the (hidden) window. */
const HIDDEN_STATE: WindowState = { focused: false, visible: false };
let sinkWindowState: WindowState = HIDDEN_STATE;

const realWindowState = (win: BrowserWindow | undefined): WindowState =>
  win === undefined || win.isDestroyed()
    ? HIDDEN_STATE
    : { focused: win.isFocused(), visible: win.isVisible() && !win.isMinimized() };

/** Posts the window state to the current server child (call on focus/blur/show/hide/minimize/restore and on every server ready). */
export const announceWindowState = (
  getWindow: () => BrowserWindow | undefined,
  post: (m: SHELL_TO_SERVER) => void,
): void => {
  const state = e2eHidden() ? sinkWindowState : realWindowState(getWindow());
  post({ type: "window-state", focused: state.focused, visible: state.visible });
};

interface Live {
  close(): void;
  onClick?: () => void;
}

export const installNotifier = (
  getWindow: () => BrowserWindow | undefined,
  post: (m: SHELL_TO_SERVER) => void,
  /** Brings this Mac's window to the front, or opens it when it is closed (AFT-657). A hidden E2E window is never shown. */
  openMain: () => void,
): {
  handle(m: ServerToShell): void;
  showRemote(
    win: BrowserWindow,
    m: { readonly notificationId: string; readonly title: string; readonly body: string; readonly silent: boolean },
    onClick: () => void,
  ): void;
  dispose(): void;
} => {
  const sink = e2eHidden();
  // Insertion order = age: the first key is the oldest. Holding the object keeps it from GC.
  const live = new Map<string, Live>();
  const log: RecordedNotification[] = [];

  /** Tells the server the notification is gone, so it releases the click target (R9-5). Idempotent there. */
  const closed = (id: string): void => {
    post({ type: "notification-closed", notificationId: id });
  };
  const drop = (id: string): void => {
    live.delete(id);
  };
  const close = (id: string): void => {
    const entry = live.get(id);
    if (entry === undefined) return;
    drop(id);
    entry.close();
  };

  const focusSpecificWindow = (win: BrowserWindow | undefined): void => {
    // A hidden E2E window is never restored or focused (and the sink never gets here).
    if (win === undefined || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    app.focus({ steal: true });
  };

  /** The click path both the real notification and the sink's `click(id)` run. */
  const clicked = (id: string): void => {
    const entry = live.get(id);
    if (entry?.onClick !== undefined) {
      entry.onClick();
      close(id);
      return;
    }
    openMain();
    // A respawned server drops ids it does not know; post goes to the current child.
    post({ type: "notification-click", notificationId: id });
    close(id);
  };

  const evictOldest = (): void => {
    while (live.size > MAIN_NOTIFICATIONS_MAX) {
      const oldest = live.keys().next().value;
      if (oldest === undefined) return;
      close(oldest);
      // `close()` on a real notification need not emit its `close` event: say so explicitly.
      closed(oldest);
    }
  };

  const show = (m: Extract<ServerToShell, { type: "notify" }>): void => {
    close(m.notificationId);
    if (sink) {
      const entry: RecordedNotification = {
        at: Date.now(),
        id: m.notificationId,
        title: m.title,
        body: m.body,
        silent: m.silent,
      };
      log.push(entry);
      if (log.length > SINK_LOG_MAX) log.splice(0, log.length - SINK_LOG_MAX);
      live.set(m.notificationId, {
        close: () => {
          entry.closedAt = Date.now();
          closed(m.notificationId);
        },
      });
      evictOldest();
      return; // never `.show()`: no notification or permission prompt on a screen
    }
    if (!Notification.isSupported()) {
      console.error("[desktop] notifications are not supported here; dropped");
      return;
    }
    const n = new Notification({ title: m.title, body: m.body, silent: m.silent });
    n.on("click", () => clicked(m.notificationId));
    /** Gone (dismissed, closed or refused): release our entry here and the target on the server. */
    const gone = () => {
      // Only drop our own entry: a replacement with the same id may already be live.
      const ours = live.get(m.notificationId)?.close === closer;
      if (ours) drop(m.notificationId);
      if (ours || !live.has(m.notificationId)) closed(m.notificationId);
    };
    n.on("close", gone);
    // A notification the OS refused to show would otherwise stay referenced until evicted.
    n.on("failed", gone);
    const closer = () => n.close();
    live.set(m.notificationId, { close: closer });
    evictOldest();
    n.show();
  };

  const showRemote = (
    win: BrowserWindow,
    m: { readonly notificationId: string; readonly title: string; readonly body: string; readonly silent: boolean },
    onClick: () => void,
  ): void => {
    close(m.notificationId);
    const runClick = () => {
      if (!sink) focusSpecificWindow(win);
      onClick();
    };
    if (sink) {
      const entry: RecordedNotification = {
        at: Date.now(),
        id: m.notificationId,
        title: m.title,
        body: m.body,
        silent: m.silent,
      };
      log.push(entry);
      if (log.length > SINK_LOG_MAX) log.splice(0, log.length - SINK_LOG_MAX);
      live.set(m.notificationId, {
        close: () => {
          entry.closedAt = Date.now();
        },
        onClick: runClick,
      });
      evictOldest();
      return;
    }
    if (!Notification.isSupported()) return;
    const n = new Notification({ title: m.title, body: m.body, silent: m.silent });
    n.on("click", () => {
      runClick();
      close(m.notificationId);
    });
    const closer = () => n.close();
    const gone = () => {
      if (live.get(m.notificationId)?.close === closer) drop(m.notificationId);
    };
    n.on("close", gone);
    n.on("failed", gone);
    live.set(m.notificationId, { close: closer, onClick: runClick });
    evictOldest();
    n.show();
  };

  const handle = (raw: ServerToShell): void => {
    // Validated again here: this is the only door to the OS notification centre.
    const msg = decodeShell(raw);
    if (Option.isNone(msg)) {
      console.error("[desktop] dropped a malformed notification message");
      return;
    }
    if (msg.value.type === "notify") show(msg.value);
    else if (msg.value.type === "keep-awake") serverKeepAwake(msg.value.on);
    else if (msg.value.type === "notify-close") close(msg.value.notificationId);
    // The rest is routed before this: `browser-command` to the browser pane, `background-state` and
    // `update-swap` to `background.ts`.
  };

  if (sink) {
    globalThis.__aftermathNotify = {
      log,
      click: (id) => {
        if (live.has(id)) clicked(id);
      },
      setWindowState: (s) => {
        sinkWindowState = { focused: s.focused, visible: s.visible };
        announceWindowState(getWindow, post);
      },
      live: () => live.size,
    };
  }

  return {
    handle,
    showRemote,
    dispose: () => {
      for (const id of [...live.keys()]) close(id);
      if (sink) {
        globalThis.__aftermathNotify = undefined;
        sinkWindowState = HIDDEN_STATE;
      }
    },
  };
};

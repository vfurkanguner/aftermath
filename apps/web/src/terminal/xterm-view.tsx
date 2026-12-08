import { XTERM_SCROLLBACK_LINES } from "@aftermath/contracts";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import { motionAllowed, onMotionAllowedChange } from "@/motion/reduced";
import { attach, resize, write } from "./terminal-client";

/*
 * One xterm on one PTY. The DOM renderer only (no WebGL or canvas addon): the CSP stays as it
 * is. Output is written at most once per animation frame (once per timer turn while the page
 * is hidden, where frames stop). Nothing here logs terminal bytes.
 */

const WEB_LINK_PROTOCOLS = new Set(["http:", "https:"]);
const FONT_FAMILY = 'ui-monospace, "SF Mono", Menlo, monospace';
const FONT_SIZE_PX = 12;
/**
 * xterm draws with concrete colours, so the terminal tokens (`--terminal-*`, styles.css) are read
 * from the element once, when the terminal is made. They are the same under every theme.
 */
const themeOf = (el: HTMLElement) => {
  const css = getComputedStyle(el);
  const token = (name: string) => css.getPropertyValue(name).trim();
  const fg = token("--terminal-fg");
  return { background: token("--terminal-bg"), foreground: fg, cursor: fg, selectionBackground: token("--terminal-selection") };
};

const utf8 = new TextEncoder();
/**
 * Output waiting for its frame, in UTF-16 code units. A chunk is acked only once xterm has
 * written it, so this rarely holds more than one server batch; past this it is written at once.
 */
const PENDING_MAX_UNITS = 4 * 1024 * 1024;

/**
 * Hands an `http:`/`https:` link to the desktop's window-open handler, which opens it in the
 * default browser and denies the window. Anything else is ignored.
 */
export const openWebLink = (uri: string): void => {
  let protocol: string;
  try {
    protocol = new URL(uri).protocol;
  } catch {
    return;
  }
  if (WEB_LINK_PROTOCOLS.has(protocol)) window.open(uri, "_blank", "noopener");
};

export interface TerminalExit {
  readonly exitCode: number | null;
  readonly signal: number | null;
}

export interface XtermViewProps {
  readonly terminalId: string;
  readonly onExit: (exit: TerminalExit) => void;
  readonly onGone: () => void;
  /** Input was refused whole: the shell is not reading and too much is unsent already. */
  readonly onInputRefused?: () => void;
}

/** The mounted views' "clear the screen and scrollback", by terminal id (the dock tab's Clear). */
const clearers = new Map<string, () => void>();

/** Clears a mounted terminal view's screen and scrollback; `false` when none shows `terminalId`. */
export const clearTerminalView = (terminalId: string): boolean => {
  const clear = clearers.get(terminalId);
  if (clear === undefined) return false;
  clear();
  return true;
};

export function XtermView({ terminalId, onExit, onGone, onInputRefused }: XtermViewProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const callbacks = useRef({ onExit, onGone, onInputRefused });
  callbacks.current = { onExit, onGone, onInputRefused };
  const [size, setSize] = useState<{ cols: number; rows: number } | null>(null);
  const [replayBytes, setReplayBytes] = useState(0);
  const [superseded, setSuperseded] = useState(false);
  /** Bumped by "Reattach": the effect below re-runs and takes the terminal back. */
  const [attachNonce, setAttachNonce] = useState(0);
  const [linkTarget, setLinkTarget] = useState<string | null>(null);

  useEffect(() => {
    const root = rootRef.current;
    if (root === null) return;
    setSuperseded(false);
    /** The OSC 8 target currently shown to the owner; nothing opens unless it is this one. */
    let shownLink: string | null = null;
    const term = new Terminal({
      scrollback: XTERM_SCROLLBACK_LINES,
      fontFamily: FONT_FAMILY,
      fontSize: FONT_SIZE_PX,
      // A blinking cursor is an animation: off under "Reduce motion", live with the setting.
      cursorBlink: motionAllowed(),
      allowProposedApi: false,
      theme: themeOf(root),
      // OSC 8 links come from program output: the label may lie, so the real target is shown on
      // hover and a click only opens what the owner has seen (a click with no hover shows it).
      linkHandler: {
        activate: (_e, uri) => {
          if (shownLink !== uri) {
            shownLink = uri;
            setLinkTarget(uri);
            return;
          }
          openWebLink(uri);
        },
        hover: (_e, uri) => {
          shownLink = uri;
          setLinkTarget(uri);
        },
        leave: () => {
          shownLink = null;
          setLinkTarget(null);
        },
        allowNonHttpProtocols: false,
      },
    });
    const fit = new FitAddon();
    const links = new WebLinksAddon((_e, uri) => openWebLink(uri));
    term.loadAddon(fit);
    term.loadAddon(links);
    term.open(root);
    // The prompt line stays; everything above it (and the scrollback) goes.
    const clear = (): void => term.clear();
    clearers.set(terminalId, clear);

    let disposed = false;
    let pending: string[] = [];
    let pendingUnits = 0;
    /** Acks of the pending chunks: each settles once xterm has written its chunk. */
    let acks: (() => void)[] = [];
    /** The scheduled flush: a frame while visible, a timer while hidden. */
    let frame: number | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cancelFrame = (): void => {
      if (frame !== null) cancelAnimationFrame(frame);
      if (timer !== null) clearTimeout(timer);
      frame = null;
      timer = null;
    };
    /**
     * A hidden page (minimized, occluded) gets no frames: flushing on a timer keeps acks, and so
     * the shell's running command, going.
     */
    const scheduleFlush = (): void => {
      if (frame !== null || timer !== null) return;
      if (document.visibilityState === "hidden") timer = setTimeout(flush, 0);
      else frame = requestAnimationFrame(flush);
    };
    const onVisibility = (): void => {
      if (document.visibilityState !== "hidden" || frame === null) return;
      cancelFrame();
      flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    /** Settles the acks of output that will never be written (superseded or torn down). */
    const dropPending = (): void => {
      pending = [];
      pendingUnits = 0;
      for (const ack of acks.splice(0)) ack();
    };
    const flush = (): void => {
      frame = null;
      timer = null;
      if (disposed || pending.length === 0) return;
      const data = pending.join("");
      const done = acks;
      pending = [];
      pendingUnits = 0;
      acks = [];
      // One write per frame; the stream is acked only once xterm has parsed it.
      term.write(data, () => {
        for (const ack of done) ack();
      });
    };

    /** Fits to the element; skipped while it has no width (a hidden tab). */
    const fitNow = (): void => {
      if (disposed || root.clientWidth === 0 || root.clientHeight === 0) return;
      fit.fit();
    };

    let synced = false;
    const onResize = term.onResize(({ cols, rows }) => {
      setSize({ cols, rows });
      resize(terminalId, cols, rows);
    });
    const onData = term.onData((data) => {
      if (!write(terminalId, data)) callbacks.current.onInputRefused?.();
    });

    const observer = new ResizeObserver(() => {
      if (disposed || root.clientWidth === 0 || root.clientHeight === 0) return;
      // A changed size reaches the PTY through `onResize`.
      fitNow();
      if (!synced) {
        // The PTY was opened from an estimate: send the measured size once.
        synced = true;
        setSize({ cols: term.cols, rows: term.rows });
        resize(terminalId, term.cols, term.rows);
      }
      // A tab shown again is repainted from the buffer it kept filling while hidden.
      term.refresh(0, term.rows - 1);
    });
    observer.observe(root);

    const detach = attach(terminalId, (e) => {
      if (disposed) return;
      if (e.type === "data") {
        // Acked once xterm has written it, so a view that falls behind holds the server back.
        return new Promise<void>((ack) => {
          pending.push(e.data);
          pendingUnits += e.data.length;
          acks.push(ack);
          if (pendingUnits >= PENDING_MAX_UNITS) {
            cancelFrame();
            flush();
          } else {
            scheduleFlush();
          }
        });
      }
      if (e.type === "replay") {
        // A (re)attach: the ring is everything there is, so what was pending is in it too.
        cancelFrame();
        dropPending();
        term.reset();
        setReplayBytes(utf8.encode(e.data).length);
        // A resize sent while the socket was down was lost: send the size again.
        if (synced && root.clientWidth > 0 && root.clientHeight > 0) {
          resize(terminalId, term.cols, term.rows);
        }
        return new Promise<void>((ack) => term.write(e.data, ack));
      }
      if (e.type === "superseded") {
        setSuperseded(true);
        return undefined;
      }
      if (e.type === "exit") callbacks.current.onExit({ exitCode: e.exitCode, signal: e.signal });
      else callbacks.current.onGone();
      return undefined;
    });

    const stopMotionWatch = onMotionAllowedChange(() => {
      term.options.cursorBlink = motionAllowed();
    });

    return () => {
      disposed = true;
      if (clearers.get(terminalId) === clear) clearers.delete(terminalId);
      stopMotionWatch();
      cancelFrame();
      dropPending();
      document.removeEventListener("visibilitychange", onVisibility);
      detach();
      onData.dispose();
      onResize.dispose();
      links.dispose();
      fit.dispose();
      observer.disconnect();
      term.dispose();
    };
  }, [terminalId, attachNonce]);

  return (
    <div className="relative h-full w-full">
      <div
        ref={rootRef}
        data-testid="terminal-view"
        data-cols={size?.cols}
        data-rows={size?.rows}
        data-replay-bytes={replayBytes}
        className="h-full w-full overflow-hidden"
      />
      {linkTarget !== null && (
        <div
          data-testid="terminal-link-target"
          className="pointer-events-none absolute bottom-0 left-0 max-w-full truncate bg-black/80 px-2 py-0.5 text-xs text-neutral-200"
        >
          {linkTarget}
        </div>
      )}
      {superseded && (
        <div
          data-testid="terminal-superseded"
          className="absolute inset-x-0 top-0 flex items-center justify-between gap-2 bg-amber-900/90 px-3 py-1 text-xs text-amber-50"
        >
          <span>Attached in another view</span>
          <button
            type="button"
            data-testid="terminal-reattach"
            className="rounded border border-amber-200/50 px-2 py-0.5"
            onClick={() => setAttachNonce((n) => n + 1)}
          >
            Reattach
          </button>
        </div>
      )}
    </div>
  );
}

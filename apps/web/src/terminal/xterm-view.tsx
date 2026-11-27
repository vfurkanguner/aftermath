import { XTERM_SCROLLBACK_LINES } from "@aftermath/contracts";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import { attach, resize, write } from "./terminal-client";

/*
 * One xterm on one PTY. The DOM renderer only (no WebGL or canvas addon): the CSP stays as it
 * is. Output is written at most once per animation frame. Nothing here logs terminal bytes.
 */

const WEB_LINK_PROTOCOLS = new Set(["http:", "https:"]);
const FONT_FAMILY = 'ui-monospace, "SF Mono", Menlo, monospace';
const FONT_SIZE_PX = 12;
const THEME = {
  background: "#0d0d0d",
  foreground: "#ececec",
  cursor: "#ececec",
  selectionBackground: "rgba(236,236,236,0.2)",
};

const utf8 = new TextEncoder();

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
}

export function XtermView({ terminalId, onExit, onGone }: XtermViewProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const callbacks = useRef({ onExit, onGone });
  callbacks.current = { onExit, onGone };
  const [size, setSize] = useState<{ cols: number; rows: number } | null>(null);
  const [replayBytes, setReplayBytes] = useState(0);

  useEffect(() => {
    const root = rootRef.current;
    if (root === null) return;
    const term = new Terminal({
      scrollback: XTERM_SCROLLBACK_LINES,
      fontFamily: FONT_FAMILY,
      fontSize: FONT_SIZE_PX,
      cursorBlink: true,
      allowProposedApi: false,
      theme: THEME,
      linkHandler: { activate: (_e, uri) => openWebLink(uri) },
    });
    const fit = new FitAddon();
    const links = new WebLinksAddon((_e, uri) => openWebLink(uri));
    term.loadAddon(fit);
    term.loadAddon(links);
    term.open(root);

    let disposed = false;
    let pending: string[] = [];
    let frame: number | null = null;
    const flush = (): void => {
      frame = null;
      if (disposed || pending.length === 0) return;
      const data = pending.join("");
      pending = [];
      term.write(data);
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
    const onData = term.onData((data) => write(terminalId, data));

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
        pending.push(e.data);
        if (frame === null) frame = requestAnimationFrame(flush);
      } else if (e.type === "replay") {
        // A (re)attach: the ring is everything there is, so what was pending is in it too.
        pending = [];
        if (frame !== null) {
          cancelAnimationFrame(frame);
          frame = null;
        }
        term.reset();
        term.write(e.data);
        setReplayBytes(utf8.encode(e.data).length);
      } else if (e.type === "exit") {
        callbacks.current.onExit({ exitCode: e.exitCode, signal: e.signal });
      } else {
        callbacks.current.onGone();
      }
    });

    return () => {
      disposed = true;
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      pending = [];
      detach();
      onData.dispose();
      onResize.dispose();
      links.dispose();
      fit.dispose();
      observer.disconnect();
      term.dispose();
    };
  }, [terminalId]);

  return (
    <div
      ref={rootRef}
      data-testid="terminal-view"
      data-cols={size?.cols}
      data-rows={size?.rows}
      data-replay-bytes={replayBytes}
      className="h-full w-full overflow-hidden"
    />
  );
}

import { FRAME_PATH } from "@aftermath/contracts";
import { forwardRef } from "react";

/*
 * The one place untrusted HTML is shown inline (spec 2026-12-07 §3.4): an iframe on the server's
 * `/frame/<cap>/…` route, whose CSP `sandbox` already makes it an opaque origin. The `sandbox`
 * attribute here is the second layer: scripts and forms only, never `allow-same-origin`, popups,
 * modals or top navigation. No feature is delegated (`allow=""`), no referrer is sent.
 */

export const FRAME_SANDBOX = "allow-scripts allow-forms";

/** This Mac's server's http origin (`ws://127.0.0.1:p/rpc` → `http://127.0.0.1:p`). */
const localOrigin = (): string | null => {
  try {
    const config = window.aftermath;
    if (config === undefined) return null;
    const url = new URL(config.serverUrl);
    if (url.protocol !== "ws:" || url.hostname !== "127.0.0.1") return null;
    url.protocol = "http:";
    return url.origin;
  } catch {
    return null;
  }
};

/** The same, for what that server renders of its own; `null` in a host's window. */
const serverOrigin = (): string | null => (window.aftermathRemote !== undefined ? null : localOrigin());

/** Whether this window can show renders (this Mac's own window, connected to its own server). */
export const canRender = (): boolean => serverOrigin() !== null;

/** A grant's server-relative URL as the frame's src; `null` for anything but `FRAME_PATH/…` on the server. */
export const frameSrc = (grantUrl: string): string | null => srcAt(serverOrigin(), grantUrl);
/** The same for a design's screen, which a host's window shows from this Mac too (`GrantDesignScreen`). */
export const screenSrc = (grantUrl: string): string | null => srcAt(localOrigin(), grantUrl);

const srcAt = (origin: string | null, grantUrl: string): string | null => {
  if (origin === null) return null;
  try {
    const url = new URL(grantUrl, origin);
    return url.origin === origin && url.pathname.startsWith(`${FRAME_PATH}/`) ? url.toString() : null;
  } catch {
    return null;
  }
};

export const SandboxedFrame = forwardRef<
  HTMLIFrameElement,
  { src: string; title: string; height: number | string; testId?: string; /** Load at once (an MCP App view). */ eager?: boolean; /** No tab stop: what holds it has the keyboard. */ inert?: boolean; onLoad?: () => void }
>(
  function SandboxedFrame({ src, title, height, testId, eager, inert, onLoad }, ref) {
    return (
      <iframe
        ref={ref}
        data-testid={testId}
        src={src}
        onLoad={onLoad}
        title={title}
        {...(inert === true ? { tabIndex: -1 } : {})}
        sandbox={FRAME_SANDBOX}
        allow=""
        referrerPolicy="no-referrer"
        loading={eager === true ? "eager" : "lazy"}
        style={{ height }}
        className="block w-full rounded-b-lg border-0 bg-white"
      />
    );
  },
);

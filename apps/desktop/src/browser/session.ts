import { createHash } from "node:crypto";
import { type Session, session } from "electron";

/*
 * The browser pane's sessions (spec 2026-12-07 §3.2): one persistent partition per project, never
 * the app's own session or a remote host's. Every permission is denied (camera, microphone,
 * location, notifications, HID, serial, USB, screen capture), downloads are cancelled, and only
 * web schemes load (DevTools' own schemes excepted).
 */

const PARTITION_PREFIX = "persist:browser-";
const PARTITION_HASH_CHARS = 16;

/** Schemes a page in the browser may request. */
const LOADABLE = new Set(["http:", "https:", "ws:", "wss:", "data:", "blob:", "about:", "devtools:", "chrome-devtools:"]);

export const browserPartition = (projectId: string): string =>
  `${PARTITION_PREFIX}${createHash("sha256").update(projectId).digest("hex").slice(0, PARTITION_HASH_CHARS)}`;

/** Whether a request a browser page makes may go out (by scheme only). */
export const browserRequestAllowed = (url: string): boolean => {
  try {
    return LOADABLE.has(new URL(url).protocol);
  } catch {
    return false;
  }
};

const configured = new WeakSet<Session>();

const harden = (ses: Session): void => {
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  ses.on("will-download", (event, item) => {
    event.preventDefault();
    item.cancel();
  });
  ses.on("select-hid-device", (event, _details, callback) => {
    event.preventDefault();
    callback();
  });
  ses.on("select-serial-port", (event, _ports, _contents, callback) => {
    event.preventDefault();
    callback("");
  });
  ses.on("select-usb-device", (event, _details, callback) => {
    event.preventDefault();
    callback();
  });
  ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !browserRequestAllowed(details.url) }));
};

/** The project's browser session, hardened once. */
export const browserSession = (projectId: string): Session => {
  const ses = session.fromPartition(browserPartition(projectId));
  if (!configured.has(ses)) {
    harden(ses);
    configured.add(ses);
  }
  return ses;
};

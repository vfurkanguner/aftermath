import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BrowserWindow } from "electron";

const here = path.dirname(fileURLToPath(import.meta.url));
const BACKGROUND = "#0d0d0d";
const WIDTH = 1440;
const HEIGHT = 900;
const MIN_WIDTH = 960;
const MIN_HEIGHT = 600;
const WEB_INDEX = path.resolve(here, "../../web/dist/index.html");

export interface ServerEndpoint {
  readonly port: number;
  readonly token: string;
}

const errorPage = (message: string): string => {
  const escaped = message.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Server failed to start</title>
<style>body{background:${BACKGROUND};color:#ececec;font:14px -apple-system,system-ui,sans-serif;padding:64px}
h1{font-size:18px}pre{color:#ef4444;white-space:pre-wrap}</style></head>
<body><h1>Server failed to start</h1><pre>${escaped}</pre></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
};

/** Opens the window. `server` is null when the server failed: the error page is shown instead. */
export const openWindow = async (
  server: ServerEndpoint | { error: string },
): Promise<BrowserWindow> => {
  const failure = "error" in server ? server.error : undefined;
  const endpoint = "error" in server ? undefined : server;
  const win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    backgroundColor: BACKGROUND,
    titleBarStyle: "hiddenInset",
    webPreferences: {
      preload: path.join(here, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: endpoint
        ? [
            `--aftermath-server-url=ws://127.0.0.1:${endpoint.port}/rpc`,
            `--aftermath-token=${endpoint.token}`,
          ]
        : [],
    },
  });
  // Nothing the renderer does may open a window or leave the app's own page, and
  // denied URLs are never handed to the external browser.
  const rendererUrl = process.env.AFTERMATH_RENDERER_URL;
  const builtUrl = pathToFileURL(WEB_INDEX).href;
  const isAllowed = (url: string): boolean => {
    if (!rendererUrl) return url === builtUrl;
    try {
      return new URL(url).origin === new URL(rendererUrl).origin;
    } catch {
      return false; // fail closed on anything unparseable
    }
  };
  const guard = (event: { preventDefault(): void }, url: string) => {
    if (!isAllowed(url)) event.preventDefault();
  };
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => guard(event, event.url));
  win.webContents.on("will-redirect", (event) => guard(event, event.url));
  if (failure !== undefined) {
    console.error("[desktop] showing error page");
    await win.loadURL(errorPage(failure));
    return win;
  }
  if (rendererUrl) await win.loadURL(rendererUrl);
  else await win.loadFile(WEB_INDEX);
  return win;
};

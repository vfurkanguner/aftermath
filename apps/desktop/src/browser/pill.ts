import { type BrowserWindow, WebContentsView } from "electron";
import type { BrowserRect } from "../ipc.js";

/*
 * The line over a page the agent is using, with its button: a small view of its own, because a
 * page's view covers the app's HTML and nothing may be put into a page the agent reads and clicks.
 */

const HEIGHT = 44;
const BOTTOM = 14;
const MARGIN = 12;
/** Followed by the button; never loaded. */
const PRESSED = "https://pressed.invalid/";

const escaped = (s: string): string => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (text: string, button: string): string => `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html,body{margin:0;height:100%;background:transparent;overflow:hidden}
body{display:flex;align-items:center;justify-content:center;font:13px/18px -apple-system,BlinkMacSystemFont,sans-serif;color:#ececee;user-select:none;cursor:default}
main{display:flex;align-items:center;gap:9px;height:38px;box-sizing:border-box;padding:0 5px 0 13px;border:1px solid #2c2c2f;border-radius:10px;background:#0d0d0e;white-space:nowrap}
i{width:11px;height:11px;border:1.5px solid #3a3a3e;border-top-color:#9a9aa0;border-radius:50%;animation:s .9s linear infinite}
a{margin-left:3px;padding:4px 10px;border-radius:7px;background:#2a2a2d;color:#ececee;text-decoration:none;font-weight:500;cursor:default}
a:hover{background:#343438}
@keyframes s{to{transform:rotate(1turn)}}
@media (prefers-reduced-motion:reduce){i{animation:none}}
</style><main role="status"><i></i>${escaped(text)}<a href="${PRESSED}" role="button">${escaped(button)}</a></main>`;

export class Pill {
  private view: WebContentsView | null = null;
  private shown = "";
  private width = 300;
  private over: BrowserRect | null = null;

  constructor(private readonly win: BrowserWindow) {}

  show(over: BrowserRect, text: string, button: string, pressed: () => void): void {
    this.over = over;
    if (this.view !== null && this.shown === text) {
      this.lay();
      return;
    }
    this.hide();
    this.over = over;
    this.shown = text;
    const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false } });
    this.view = view;
    view.setBackgroundColor("#00000000");
    const wc = view.webContents;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("will-navigate", (event) => {
      event.preventDefault();
      if (event.url === PRESSED && this.view === view) pressed();
    });
    void wc
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page(text, button))}`)
      .then(() => wc.executeJavaScript("document.querySelector('main').offsetWidth"))
      .then((width: unknown) => {
        if (this.view !== view || this.win.isDestroyed()) return;
        this.width = typeof width === "number" ? width : this.width;
        this.win.contentView.addChildView(view);
        this.lay();
      })
      .catch(() => undefined);
  }

  private lay(): void {
    if (this.view === null || this.over === null) return;
    const width = Math.min(this.width + 4, Math.max(1, this.over.width - MARGIN));
    this.view.setBounds({
      x: Math.round(this.over.x + (this.over.width - width) / 2),
      y: Math.round(this.over.y + this.over.height - HEIGHT - BOTTOM),
      width: Math.round(width),
      height: HEIGHT,
    });
  }

  hide(): void {
    const view = this.view;
    this.view = null;
    this.over = null;
    if (view === null) return;
    if (!this.win.isDestroyed()) this.win.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close();
  }
}

import { BROWSER_SCREENSHOT_MAX, PAGE_PICKS_MAX } from "@aftermath/contracts";
import type { NativeImage, WebContents } from "electron";
import type { BrowserPick, BrowserRect } from "../ipc.js";
import { pagePicker, type PageElement, type PageKept, type PageRect, type PickerPage, type PickerPageEvent } from "./picker-page.js";

/*
 * Selecting on one page of the browser: puts the page's side (`picker-page.ts`) in a world of its
 * own, waits for what is selected there, and takes its picture. The page's side is lost with every
 * load, and put back with what was selected.
 */

/** The JavaScript world the picker runs in: the page's own scripts cannot reach it. */
const WORLD = 1207;
const NAME = "__aftermathPicker";
const CROP_PAD = 8;
/** What is shown around the element, before and after the agent changed it. */
const REGION_PAD_X = 24;
const REGION_PAD_Y = 56;
const REGION_IMAGE_MAX = 560;
const JPEG_QUALITY = 82;
const WORDS_MAX = 80;
const SELECTOR_MAX = 400;
const HTML_MAX = 600;
const TITLE_MAX = 300;

export type PickerEvent =
  | { readonly type: "picked"; readonly pick: BrowserPick }
  | { readonly type: "gone"; readonly id: string; readonly gone: boolean };

const grown = (r: PageRect, x: number, y: number): BrowserRect => ({ x: r.x - x, y: r.y - y, width: r.width + 2 * x, height: r.height + 2 * y });
const fitted = (image: NativeImage, max: number): NativeImage => {
  const { width, height } = image.getSize();
  const scale = Math.min(1, max / Math.max(width, height, 1));
  return scale === 1 ? image : image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) });
};

export class PagePicker {
  private on = false;
  private says: string | null = null;
  private kept: PageKept[] = [];
  private mark: string | null = null;
  /** The page's side of the page shown now; another load makes another. */
  private page: Promise<void> | null = null;
  private load = 0;

  constructor(
    private readonly wc: WebContents,
    private readonly tell: (event: PickerEvent) => void,
  ) {}

  get selecting(): boolean {
    return this.on;
  }

  /** Another page has its place: what was in the old one is gone, and what it still says is not heard. */
  replaced(): void {
    this.load += 1;
    this.page = null;
  }

  /** It is done loading: what belongs on it is put back. It may say so more than once for one page, which keeps its side. */
  loaded(): void {
    if (this.on || this.kept.length > 0) void this.sync();
  }

  select(on: boolean, says: string | null): void {
    this.on = on;
    this.says = says;
    void this.sync();
  }

  /** Only these stay selected; `mark`: what they say of themselves meanwhile. */
  keep(ids: ReadonlyArray<string>, mark: string | null): void {
    this.kept = this.kept.filter((k) => ids.includes(k.id));
    this.mark = mark;
    if (this.page !== null || this.kept.length > 0) void this.sync();
  }

  /** What a place of the page looks like now, as a small JPEG; null when it is not on the screen. */
  async region(place: BrowserRect): Promise<string | null> {
    const image = await this.shoot(place);
    return image === null ? null : `data:image/jpeg;base64,${fitted(image, REGION_IMAGE_MAX).toJPEG(JPEG_QUALITY).toString("base64")}`;
  }

  /** Runs `work` with nothing of the picker on the page (the agent looks at it). */
  async without<T>(work: () => Promise<T>): Promise<T> {
    if (this.page === null) return work();
    await this.ask("hide(null)").catch(() => undefined);
    try {
      return await work();
    } finally {
      void this.ask("show()").catch(() => undefined);
    }
  }

  private run(code: string): Promise<unknown> {
    return this.wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code }]);
  }
  private ask(call: string): Promise<unknown> {
    return this.run(`globalThis.${NAME}.${call}`);
  }

  private async sync(): Promise<void> {
    if (this.wc.isDestroyed() || this.wc.isLoadingMainFrame()) return;
    if (this.page === null) {
      const load = this.load;
      this.page = this.run(`globalThis.${NAME} ??= (${pagePicker.toString()})(); undefined`).then(() => {
        void this.listen(load);
      });
    }
    try {
      await this.page;
      const { select, keep }: Record<keyof Pick<PickerPage, "select" | "keep">, string> = {
        select: `select(${JSON.stringify(this.on)}, ${JSON.stringify(this.says)})`,
        keep: `keep(${JSON.stringify(this.kept)}, ${JSON.stringify(this.mark)})`,
      };
      await this.ask(keep);
      await this.ask(select);
    } catch {
      // The page went away meanwhile: `loaded` starts over.
    }
  }

  private async listen(load: number): Promise<void> {
    while (this.load === load && !this.wc.isDestroyed()) {
      let event: PickerPageEvent;
      try {
        event = (await this.ask("next()")) as PickerPageEvent;
      } catch {
        return;
      }
      if (this.load !== load) return;
      if (event.type === "gone") this.tell({ type: "gone", id: event.id, gone: event.gone });
      else if (event.type === "picked") await this.picked(event.pick);
    }
  }

  private async picked(p: PageElement): Promise<void> {
    if (this.kept.length >= PAGE_PICKS_MAX) {
      void this.sync();
      return;
    }
    const kept: PageKept = { id: p.id, kind: p.kind, label: p.label.slice(0, WORDS_MAX), selector: p.selector.slice(0, SELECTOR_MAX), place: p.place };
    this.kept.push(kept);
    const pad = p.kind === "area" ? 0 : CROP_PAD;
    const region = grown(p.place, REGION_PAD_X, REGION_PAD_Y);
    const picture = await this.shoot(grown(p.place, pad, pad));
    const before = await this.region(region);
    if (this.wc.isDestroyed()) return;
    this.tell({
      type: "picked",
      pick: {
        ...kept,
        html: p.html.slice(0, HTML_MAX),
        url: this.wc.getURL(),
        title: this.wc.getTitle().slice(0, TITLE_MAX),
        picture: picture === null ? null : fitted(picture, BROWSER_SCREENSHOT_MAX).toDataURL(),
        region,
        before,
      },
    });
  }

  private async shoot(place: BrowserRect): Promise<NativeImage | null> {
    if (this.page === null) await this.sync();
    try {
      const at = (await this.ask(`hide(${JSON.stringify(place)})`)) as PageRect | null;
      if (at === null) return null;
      const zoom = this.wc.getZoomFactor();
      const image = await this.wc.capturePage(
        { x: Math.floor(at.x * zoom), y: Math.floor(at.y * zoom), width: Math.ceil(at.width * zoom), height: Math.ceil(at.height * zoom) },
        { stayHidden: true, stayAwake: true },
      );
      return image.isEmpty() ? null : image;
    } catch {
      return null;
    } finally {
      void this.ask("show()").catch(() => undefined);
    }
  }
}

import { spawnSync } from "node:child_process";
import { Menu, nativeImage, type NativeImage, nativeTheme, Tray } from "electron";
import attentionDark from "../assets/trayAttentionDark.png?inline";
import attentionDark2x from "../assets/trayAttentionDark@2x.png?inline";
import attentionLight from "../assets/trayAttentionLight.png?inline";
import attentionLight2x from "../assets/trayAttentionLight@2x.png?inline";
import template from "../assets/trayTemplate.png?inline";
import template2x from "../assets/trayTemplate@2x.png?inline";
import { IS_MAC } from "./os.js";
import type { TrayAction, TrayIcon, TrayModel } from "./tray-model.js";

/** The menu bar item (AFT-657). One per app: `background.ts` holds it, so it is never collected. */
export interface TrayItem {
  /** Shows `model`, or takes the item out of the menu bar (null). Returns whether it is there. */
  show(model: TrayModel | null): boolean;
}

/** A menu action that throws (or rejects) is logged: it must never take the app down. */
export const safeAction = (run: () => void | Promise<void>): (() => void) => () => {
  const failed = (error: unknown): void => console.error(`[desktop] menu bar action failed: ${error instanceof Error ? error.message : String(error)}`);
  try {
    void Promise.resolve(run()).catch(failed);
  } catch (error) {
    failed(error);
  }
};

const image = (at1x: string, at2x: string, isTemplate: boolean): NativeImage => {
  const made = nativeImage.createFromDataURL(at1x);
  made.addRepresentation({ scaleFactor: 2, dataURL: at2x });
  made.setTemplateImage(isTemplate);
  return made;
};

/** Where the icon stands is dark: a Linux panel is, unless KDE follows a light theme; Windows says. */
const onDark = (): boolean => {
  if (process.platform !== "linux") return nativeTheme.shouldUseDarkColors;
  return nativeTheme.shouldUseDarkColors || !(process.env.XDG_CURRENT_DESKTOP ?? "").toUpperCase().includes("KDE");
};
/** The black template in white (only macOS tints one itself). */
const whitened = (dataURL: string, scaleFactor: number): Electron.AddRepresentationOptions => {
  const made = nativeImage.createFromDataURL(dataURL);
  const { width, height } = made.getSize();
  const pixels = made.toBitmap();
  // BGRA with the colours already multiplied by the alpha, so white is the alpha itself.
  for (let i = 0; i < pixels.length; i += 4) pixels.fill(pixels[i + 3]!, i, i + 3);
  return { scaleFactor, width, height, buffer: pixels };
};

/**
 * Linux: whether the desktop shows tray icons at all (GNOME does not without an extension). An app
 * that went to a tray nobody draws could not be brought back, so there it has none.
 */
const traySeen = (): boolean => {
  if (process.platform !== "linux") return true;
  const asked = spawnSync(
    "dbus-send",
    ["--session", "--print-reply", "--dest=org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus.NameHasOwner", "string:org.kde.StatusNotifierWatcher"],
    { encoding: "utf8", timeout: 2_000 },
  );
  return asked.status === 0 && asked.stdout.includes("boolean true");
};

/** macOS tints the template itself; the attention mark has a colour, so it comes in a light and a dark one. */
const imageFor = (icon: TrayIcon): NativeImage => {
  if (icon === "template") {
    if (IS_MAC || !onDark()) return image(template, template2x, IS_MAC);
    const white = nativeImage.createEmpty();
    white.addRepresentation(whitened(template, 1));
    white.addRepresentation(whitened(template2x, 2));
    return white;
  }
  return onDark() ? image(attentionDark, attentionDark2x, false) : image(attentionLight, attentionLight2x, false);
};

export const createTray = (act: (action: TrayAction) => void | Promise<void>): TrayItem => {
  let tray: Tray | undefined;
  let shown: TrayModel | undefined;
  /** The item could not be made: the app then behaves as if it were switched off. */
  let broken = false;
  let seen: boolean | undefined;
  nativeTheme.on("updated", () => {
    if (tray !== undefined && shown !== undefined && (!IS_MAC || shown.icon === "attention")) tray.setImage(imageFor(shown.icon));
  });
  return {
    show: (model) => {
      if (model === null) {
        tray?.destroy();
        tray = undefined;
        shown = undefined;
        return false;
      }
      if (broken) return false;
      seen ??= traySeen();
      if (!seen) {
        broken = true;
        console.error("[desktop] no tray on this desktop");
        return false;
      }
      try {
        const fresh = tray === undefined;
        tray ??= new Tray(imageFor(model.icon));
        // A click opens the menu on a Mac; Windows and Linux open the app and keep the menu for the other button.
        if (fresh && !IS_MAC) tray.on("click", safeAction(() => act({ type: "open" })));
        if (!fresh && shown?.icon !== model.icon) tray.setImage(imageFor(model.icon));
        if (shown?.tooltip !== model.tooltip) tray.setToolTip(model.tooltip);
        if (JSON.stringify(shown?.menu) !== JSON.stringify(model.menu)) {
          tray.setContextMenu(
            Menu.buildFromTemplate(
              model.menu.map((m) => {
                if (m.kind === "separator") return { type: "separator" as const };
                const { action } = m;
                return action === null ? { label: m.label, enabled: false } : { label: m.label, click: safeAction(() => act(action)) };
              }),
            ),
          );
        }
        shown = model;
        return true;
      } catch (error) {
        broken = true;
        tray = undefined;
        console.error(`[desktop] no menu bar item: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
  };
};

import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/*
 * Settings › Background › Open at login on Linux: a desktop entry in the XDG autostart folder, as
 * Electron's login items are macOS's and Windows's only. The app is started with `LOGIN_FLAG`, so it
 * knows to start in the tray without a window.
 */

export const LOGIN_FLAG = "--opened-at-login";
export const AUTOSTART_FILE = "aftermath.desktop";

/** One argument of a desktop entry's `Exec` line, quoted as its specification says. */
export const execArg = (arg: string): string =>
  `"${arg.replace(/[\\"`$]/g, "\\$&").replace(/\\/g, "\\\\").replace(/%/g, "%%")}"`;

export const setLinuxAutostart = (on: boolean, home: string, env: Readonly<Record<string, string | undefined>>, execPath: string): void => {
  const config = env.XDG_CONFIG_HOME?.startsWith("/") ? env.XDG_CONFIG_HOME : path.join(home, ".config");
  const dir = path.join(config, "autostart");
  const file = path.join(dir, AUTOSTART_FILE);
  try {
    if (!on) {
      rmSync(file, { force: true });
      return;
    }
    mkdirSync(dir, { recursive: true });
    // An AppImage runs from a mount that is gone after it: what starts again is the image itself.
    const command = env.APPIMAGE || execPath;
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `[Desktop Entry]\nType=Application\nName=Aftermath\nExec=${execArg(command)} ${LOGIN_FLAG}\nX-GNOME-Autostart-enabled=true\n`);
    renameSync(tmp, file);
  } catch (error) {
    console.error(`[desktop] open at login: ${error instanceof Error ? error.message : String(error)}`);
  }
};

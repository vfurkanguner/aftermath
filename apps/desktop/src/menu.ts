import { app, BrowserWindow, Menu, type MenuItemConstructorOptions } from "electron";
import { MENU_COMMAND_CHANNEL, type MenuCommand } from "./ipc.js";
import { IS_MAC } from "./os.js";

// Close Window moves off CmdOrCtrl+W: on macOS a menu key equivalent fires
// before the page sees the key, so the default binding would close the app
// window instead of a dock tab. The renderer owns the dock keys (CmdOrCtrl+W,
// T, \, Shift+\, B, J, Shift+T, Alt+Left/Right); no item here may take any of them.
const CLOSE_WINDOW_ACCELERATOR = "Shift+CmdOrCtrl+W";
// UI 6: shown beside File › Reopen Closed Tab. `registerAccelerator: false`
// holds on Linux and Windows only (Electron): there the key still reaches the
// page (the dock's own ⇧⌘T). On macOS the item takes ⇧⌘T as its key
// equivalent, so the key goes menu → IPC → reopenClosedTab, like a click; it
// reopens once either way (the page's handler never sees that key press).
const REOPEN_TAB_ACCELERATOR = "Shift+CmdOrCtrl+T";

const sendToPage = (command: MenuCommand): void => {
  BrowserWindow.getFocusedWindow()?.webContents.send(MENU_COMMAND_CHANNEL, command);
};

export function buildAppMenu(): MenuItemConstructorOptions[] {
  const mac = IS_MAC;
  return [
    ...(mac ? [{ role: "appMenu" as const }] : []),
    {
      label: "File",
      submenu: [
        {
          label: "Reopen Closed Tab",
          accelerator: REOPEN_TAB_ACCELERATOR,
          registerAccelerator: false,
          click: () => sendToPage("reopen-closed-tab"),
        },
        { type: "separator" },
        { role: "close", accelerator: CLOSE_WINDOW_ACCELERATOR },
        ...(mac ? [] : [{ role: "quit" as const, accelerator: "Ctrl+Q" }]),
      ],
    },
    { role: "editMenu" },
    // A terminal's own copy key elsewhere (Ctrl+C stops the program); its paste is the Edit menu's
    // Paste and Match Style. The menu bar itself is not shown there, only its keys work.
    ...(mac ? [] : [{ label: "Terminal", submenu: [{ role: "copy" as const, accelerator: "Ctrl+Shift+C" }] }]),
    // Packaged builds drop Toggle Developer Tools and Force Reload.
    app.isPackaged
      ? {
          label: "View",
          submenu: [
            { role: "togglefullscreen" },
            { role: "resetZoom" },
            { role: "zoomIn" },
            { role: "zoomOut" },
          ],
        }
      : { role: "viewMenu" },
    {
      role: "window",
      submenu: [{ role: "minimize" }, { role: "zoom" }, ...(mac ? [{ type: "separator" as const }, { role: "front" as const }] : [])],
    },
  ];
}

export function installAppMenu(): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildAppMenu()));
}

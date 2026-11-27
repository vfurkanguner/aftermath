import { app, Menu, type MenuItemConstructorOptions } from "electron";

// Close Window moves off CmdOrCtrl+W: on macOS a menu key equivalent fires
// before the page sees the key, so the default binding would close the app
// window instead of a dock tab. The renderer owns the dock keys (CmdOrCtrl+W,
// T, \, Shift+\, B, J); no item here may take any of them.
const CLOSE_WINDOW_ACCELERATOR = "Shift+CmdOrCtrl+W";

function buildAppMenu(): MenuItemConstructorOptions[] {
  return [
    { role: "appMenu" },
    { label: "File", submenu: [{ role: "close", accelerator: CLOSE_WINDOW_ACCELERATOR }] },
    { role: "editMenu" },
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
      submenu: [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "front" }],
    },
  ];
}

export function installAppMenu(): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildAppMenu()));
}

import { contextBridge, ipcRenderer } from "electron";
import { CONFIG_CHANNEL, PICK_FOLDER_CHANNEL, type RendererConfig } from "./ipc.js";

// Asked over IPC, not argv: a renderer's argv is visible to every local account via `ps`.
const raw: unknown = ipcRenderer.sendSync(CONFIG_CHANNEL);
const field = (key: keyof RendererConfig): string => {
  if (typeof raw !== "object" || raw === null) return "";
  const value = (raw as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
};

contextBridge.exposeInMainWorld("aftermath", {
  serverUrl: field("serverUrl"),
  token: field("token"),
});

// A separate global so `window.aftermath` keeps exactly `serverUrl` and `token`.
contextBridge.exposeInMainWorld("aftermathShell", {
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke(PICK_FOLDER_CHANNEL),
});

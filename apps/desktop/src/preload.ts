import { contextBridge } from "electron";

const SERVER_URL_ARG = "--aftermath-server-url=";
const TOKEN_ARG = "--aftermath-token=";

const argValue = (prefix: string): string =>
  process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length) ?? "";

contextBridge.exposeInMainWorld("aftermath", {
  serverUrl: argValue(SERVER_URL_ARG),
  token: argValue(TOKEN_ARG),
});

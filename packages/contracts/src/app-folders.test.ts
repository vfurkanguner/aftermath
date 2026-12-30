import { posix, win32 } from "node:path";
import { expect, test } from "vite-plus/test";
import { appFolders } from "./app.js";

test("each system's own folder for an app's data and logs", () => {
  expect(appFolders("darwin", {}, "/Users/a", posix.join)).toEqual({ data: "/Users/a/Library/Application Support", logs: "/Users/a/Library/Logs" });
  expect(appFolders("linux", {}, "/home/a", posix.join)).toEqual({ data: "/home/a/.local/share", logs: "/home/a/.local/state" });
  expect(appFolders("linux", { XDG_DATA_HOME: "/d", XDG_STATE_HOME: "not/absolute" }, "/home/a", posix.join)).toEqual({ data: "/d", logs: "/home/a/.local/state" });
  expect(appFolders("win32", { LOCALAPPDATA: "C:\\L" }, "C:\\Users\\a", win32.join).data).toBe("C:\\L");
});

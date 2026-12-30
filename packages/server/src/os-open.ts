import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import { pathToFileURL } from "node:url";

/*
 * Opening a file in its default app, or showing it in the file manager, on the computer the server
 * runs on. Callers speak `open`'s arguments (macOS): `[path]` opens, `["-R", path]` shows. Linux has
 * `xdg-open` and the file managers' D-Bus call; inside Windows the window is on the Windows side, so
 * Explorer gets the path as Windows names it. Never a shell, and the path is always one argument.
 */

const MAC_OPEN = "/usr/bin/open";
const DBUS_MS = 3_000;
/** What Windows only shows or plays. Everything else is shown in its folder: too many kinds run there when opened. */
const DOCUMENTS = new Set(
  ("txt text md markdown log pdf rtf csv tsv json jsonl yaml yml toml doc docx xls xlsx ppt pptx odt ods odp epub " +
    "png jpg jpeg gif webp avif bmp tif tiff heic ico psd mp4 m4v mov mkv webm avi mp3 m4a wav flac ogg opus zip gz tar 7z " +
    "ts tsx jsx css scss less go rs c h cc cpp hpp cs java kt swift sql diff patch ipynb").split(" "),
);
const isDocument = (path: string): boolean => {
  const name = basename(path);
  return !name.includes(".") || DOCUMENTS.has(name.slice(name.lastIndexOf(".") + 1).toLowerCase());
};

export type HostKind = "mac" | "linux" | "wsl";

/** Whether this Linux runs inside Windows (WSL). */
export const hostKind = (platform: NodeJS.Platform = process.platform, inWindows: () => boolean = () => existsSync("/proc/sys/fs/binfmt_misc/WSLInterop") || process.env["WSL_DISTRO_NAME"] !== undefined): HostKind =>
  platform === "darwin" ? "mac" : inWindows() ? "wsl" : "linux";

export interface OpenDeps {
  readonly kind: HostKind;
  /** Runs a program to its end: whether it said yes, and what it printed. */
  readonly run: (file: string, args: ReadonlyArray<string>) => Promise<{ readonly ok: boolean; readonly out: string }>;
  /** Starts a program that may stay open (the default app itself, on some desktops). */
  readonly start: (file: string, args: ReadonlyArray<string>) => Promise<void>;
}

const real = (): OpenDeps => ({
  kind: hostKind(),
  run: (file, args) =>
    new Promise((resolve) => {
      execFile(file, [...args], { timeout: DBUS_MS, encoding: "utf8" }, (error, out) => resolve({ ok: error === null, out: String(out) }));
    }),
  start: (file, args) =>
    new Promise((resolve, reject) => {
      const child = spawn(file, [...args], { stdio: "ignore", detached: true });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    }),
});

const openMac = (args: ReadonlyArray<string>): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(MAC_OPEN, [...args], { stdio: "ignore", detached: true });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`open exited ${code}`))));
  });

/** `args` as macOS's `open` takes them. */
export const openOnHost = async (args: ReadonlyArray<string>, deps: OpenDeps = real()): Promise<void> => {
  if (deps.kind === "mac") return openMac(args);
  const asked = args[0] === "-R";
  const path = asked ? args[1] : args[0];
  if (path === undefined) return;
  if (deps.kind === "wsl") {
    const windows = (await deps.run("wslpath", ["-w", path])).out.trim();
    if (windows === "") throw new Error("the path has no Windows name");
    const show = asked || !isDocument(path);
    // Explorer splits its one argument at commas itself; a Windows path holds no quote.
    return deps.start("explorer.exe", [show ? `/select,${windows}` : windows]);
  }
  if (!asked) return deps.start("xdg-open", [path]);
  // Every large file manager answers this one; the item comes selected, as Finder shows it.
  const shown = await deps.run("dbus-send", [
    "--session",
    "--print-reply",
    "--dest=org.freedesktop.FileManager1",
    "/org/freedesktop/FileManager1",
    "org.freedesktop.FileManager1.ShowItems",
    // dbus-send ends an array's item at a comma, which a file URL may hold as it is.
    `array:string:${pathToFileURL(path).href.replaceAll(",", "%2C")}`,
    "string:",
  ]);
  if (!shown.ok) await deps.start("xdg-open", [dirname(path)]);
};

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { app, type BrowserWindow, dialog } from "electron";
import { linuxPath, type LinuxPlace, runInLinux, runProgram, runWsl } from "./wsl.js";
import { type CarriedServer, setUpLinux, type SetupAction, SetupLeft, type SetupPage } from "./wsl-setup.js";
import { nextPageAction, showSetupPage } from "./window.js";

/* Windows: `wsl-setup.ts` wired to this app, its window and this PC. */

/** TEST ONLY, and never in a packaged app: the folder with `server.json`. */
const TEST_SERVER_DIR_ENV = "AFTERMATH_TEST_LINUX_SERVER";
const serverDir = (): string => (app.isPackaged ? undefined : process.env[TEST_SERVER_DIR_ENV]) ?? path.join(process.resourcesPath, "linux");
const carriedServer = (): CarriedServer => {
  const dir = serverDir();
  const { id, machine } = JSON.parse(readFileSync(path.join(dir, "server.json"), "utf8")) as { id: string; machine: string };
  return { id, machine, archive: path.join(dir, "server.tar.gz") };
};

const system32 = (name: string): string => path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", name);
const POWERSHELL = (): string => system32("WindowsPowerShell\\v1.0\\powershell.exe");
/** `wsl.exe` elevated: Windows' own question. PowerShell reads the command as base64, so nothing is quoted. */
const wslAsAdmin = async (args: ReadonlyArray<string>): Promise<boolean> => {
  const list = args.map((a) => `'${a.replaceAll("'", "''")}'`).join(",");
  const script = `$ErrorActionPreference='Stop'; Start-Process -FilePath '${system32("wsl.exe")}' -ArgumentList ${list} -Verb RunAs -Wait`;
  const r = await runProgram(POWERSHELL(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]);
  return r.code === 0;
};

/** Restarts the PC; the app opens once by itself after it. */
const restartPc = async (): Promise<void> => {
  const once = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce";
  await runProgram(system32("reg.exe"), ["add", once, "/v", `Aftermath-${randomBytes(2).toString("hex")}`, "/d", `"${process.execPath}"`, "/f"]);
  await runProgram(system32("shutdown.exe"), ["/r", "/t", "0"]);
};

const BEGUN_FILE = "linux-setup-begun";
const begunFile = (): string => path.join(app.getPath("userData"), BEGUN_FILE);

let place: LinuxPlace | undefined;
/** The Linux the server runs in, set up when it is not; `windowOf` gives the window the pages show in. */
export const windowsLinux = async (windowOf: () => BrowserWindow): Promise<LinuxPlace> => {
  place = await setUpLinux({
    wsl: runWsl,
    wslAsAdmin,
    bash: runInLinux,
    show: (page: SetupPage) => showSetupPage(windowOf(), page),
    pressed: async () => {
      const action = await nextPageAction(windowOf());
      if (action === null) throw new SetupLeft("the window was closed");
      return action as SetupAction;
    },
    restartPc,
    begun: {
      get: () => existsSync(begunFile()),
      set: (on) => (on ? writeFileSync(begunFile(), "") : rmSync(begunFile(), { force: true })),
    },
    server: carriedServer(),
    userName: userInfo().username,
  });
  return place;
};

/** The person's home in that Linux. */
const homeOf = ({ dir }: LinuxPlace): string => dir.slice(0, dir.indexOf("/.local/share/"));
/** A path in that Linux, as Windows opens it. */
const windowsPath = ({ distro }: LinuxPlace, linux: string): string => `\\\\wsl.localhost\\${distro}${linux.replaceAll("/", "\\")}`;

/** Where the folder picker starts: work in Linux's own files is far faster than on a Windows drive. */
export const pickerStart = (): string | undefined => (place === undefined ? undefined : windowsPath(place, homeOf(place)));
export const linuxLogDir = (): string | undefined => (place === undefined ? undefined : windowsPath(place, `${homeOf(place)}/.local/state/Aftermath`));

/** A folder picked in Windows, by its Linux path; null (and a word about it) when Linux cannot see it. */
export const pickedInLinux = async (win: BrowserWindow, picked: string): Promise<string | null> => {
  const found = place === undefined ? null : await linuxPath(place.distro, picked);
  if (found === null) await dialog.showMessageBox(win, { type: "info", message: "Linux cannot open that folder", detail: "Pick one on this PC's own drives, or in Linux." });
  return found;
};

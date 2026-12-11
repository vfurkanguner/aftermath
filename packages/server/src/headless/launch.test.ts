import { describe, expect, test } from "vite-plus/test";
import { HEADLESS_DEFAULT_PORT, headlessLaunchOf } from "./launch.js";
import { healthAnswer } from "../health.js";
import { isXcodeShim } from "../git/binary.js";
import { LINUX_READ_DENIED_HOME_PATHS, READ_DENIED_HOME_PATHS, readDeniedHomePathsFor, tempWriteDirsFor } from "../sandbox/policy.js";

/** Cloud 1: the headless entry's settings, and the small platform switches beside it. */

describe("headlessLaunchOf", () => {
  test("needs an absolute data dir", () => {
    expect(headlessLaunchOf({})).toMatchObject({ ok: false, message: expect.stringMatching(/^no-data-dir:/) });
    expect(headlessLaunchOf({ AFTERMATH_DATA_DIR: "data" })).toMatchObject({ ok: false, message: expect.stringMatching(/^data-dir-relative:/) });
  });

  test("defaults: the secrets folder in the data dir, the default port", () => {
    expect(headlessLaunchOf({ AFTERMATH_DATA_DIR: "/data" })).toEqual({
      ok: true,
      launch: { dataDir: "/data", secretsDir: "/data/secrets", port: HEADLESS_DEFAULT_PORT },
    });
  });

  test("an explicit secrets folder and port", () => {
    expect(headlessLaunchOf({ AFTERMATH_DATA_DIR: "/data", AFTERMATH_SECRETS_DIR: "/run/s", AFTERMATH_PORT: "9000" })).toEqual({
      ok: true,
      launch: { dataDir: "/data", secretsDir: "/run/s", port: 9000 },
    });
    expect(headlessLaunchOf({ AFTERMATH_DATA_DIR: "/data", AFTERMATH_SECRETS_DIR: "s" })).toMatchObject({ ok: false });
  });

  test("refuses a port that is not a port", () => {
    for (const port of ["0", "65536", "80a", "-1", "1.5"]) {
      expect(headlessLaunchOf({ AFTERMATH_DATA_DIR: "/data", AFTERMATH_PORT: port }), port).toMatchObject({
        ok: false,
        message: expect.stringMatching(/^port-invalid:/),
      });
    }
  });
});

describe("healthAnswer", () => {
  test("starting (503) until ready (200); the body says nothing else", () => {
    expect(healthAnswer(false)).toEqual({ status: 503, body: { status: "starting" } });
    expect(healthAnswer(true)).toEqual({ status: 200, body: { status: "ready" } });
  });
});

describe("platform switches", () => {
  test("only macOS's /usr/bin/git is the Xcode shim", () => {
    expect(isXcodeShim("/usr/bin/git", "darwin")).toBe(true);
    expect(isXcodeShim("/usr/bin/git", "linux")).toBe(false);
    expect(isXcodeShim("/opt/homebrew/bin/git", "darwin")).toBe(false);
  });

  test("temp roots: macOS keeps /private/tmp; Linux has /tmp and no /private", () => {
    expect(tempWriteDirsFor("darwin", "/var/folders/x/T")).toEqual(["/var/folders/x/T", "/private/tmp"]);
    expect(tempWriteDirsFor("linux", "/tmp")).toEqual(["/tmp"]);
    expect(tempWriteDirsFor("linux", "/scratch")).toEqual(["/scratch", "/tmp"]);
  });

  test("Linux also denies reading the CLI's and git's credential files; macOS is unchanged", () => {
    expect(readDeniedHomePathsFor("darwin")).toEqual(READ_DENIED_HOME_PATHS);
    expect(readDeniedHomePathsFor("linux")).toEqual([...READ_DENIED_HOME_PATHS, ...LINUX_READ_DENIED_HOME_PATHS]);
    expect(LINUX_READ_DENIED_HOME_PATHS).toContain(".claude/.credentials.json");
  });
});

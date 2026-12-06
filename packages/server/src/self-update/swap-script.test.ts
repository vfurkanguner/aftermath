import { spawnSync } from "node:child_process";
import { expect, test } from "vite-plus/test";
import { shQuote, swapScript, type SwapScriptInput } from "./swap-script.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const input: SwapScriptInput = {
  appBundle: "/Applications/My Apps/Aftermath's.app",
  newBundle: "/Users/o/src/aftermath/.aftermath/self-update/apps/desktop/release/mac-arm64/Aftermath.app",
  appPid: 4242,
  appId: "local.aftermath.desktop",
  healthyMarker: "/Users/o/Library/Application Support/Aftermath/self-update/healthy",
  badShasFile: "/Users/o/Library/Application Support/Aftermath/self-update/bad-shas",
  sha: SHA,
  logFile: "/Users/o/Library/Logs/aftermath-swap.log",
};

test("shQuote survives quotes, spaces and $", () => {
  for (const s of ["plain", "a b", "it's", "$HOME `x` \"q\"", "'"]) {
    const r = spawnSync("/bin/sh", ["-c", `printf %s ${shQuote(s)}`], { encoding: "utf8" });
    expect(r.stdout).toBe(s);
  }
});

test("paths are quoted and the script is valid bash", () => {
  const script = swapScript(input);
  expect(script).toContain(`APP='/Applications/My Apps/Aftermath'\\''s.app'`);
  expect(script).toContain(`OLD='/Applications/My Apps/Aftermath'\\''s.app.old'`);
  expect(script).toContain(`MARKER='/Users/o/Library/Application Support/Aftermath/self-update/healthy'`);
  // Every use of a path goes through its quoted variable.
  expect(script).not.toMatch(/mv \$APP|ditto \$NEW|open \$APP/);
  const r = spawnSync("/bin/bash", ["-n"], { input: script, encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
});

test("quits by bundle id, then waits for the pid to exit before touching the bundle", () => {
  const script = swapScript(input);
  const quit = script.indexOf(`osascript -e 'tell application id "local.aftermath.desktop" to quit'`);
  const wait = script.indexOf(`while kill -0 "$PID"`);
  const move = script.indexOf(`mv "$APP" "$OLD"`);
  expect(script).toContain("PID=4242");
  expect(quit).toBeGreaterThan(0);
  expect(wait).toBeGreaterThan(quit);
  expect(move).toBeGreaterThan(wait);
  // A pid that never exits abandons the swap (the app is left as it is).
  expect(script).toContain("swap abandoned");
  expect(script.indexOf("swap abandoned")).toBeLessThan(move);
  expect(script).toContain(`ditto "$NEW" "$APP"`);
});

test("rollback: no healthy marker within 90 s restores .old, reopens it and marks the sha bad", () => {
  const script = swapScript(input);
  expect(script).toContain(`rm -f "$MARKER"`);
  expect(script).toContain(`while [ "$i" -lt 90 ]`);
  expect(script).toContain(`[ "$(cat "$MARKER")" = "$SHA" ]`);
  const rollback = script.slice(script.indexOf("no healthy marker"));
  expect(rollback).toContain(`echo "$SHA" >> "$BAD"`);
  expect(rollback).toContain(`mv "$OLD" "$APP"`);
  expect(rollback).toContain(`open "$APP"`);
  expect(rollback.indexOf(`rm -rf "$APP"`)).toBeLessThan(rollback.indexOf(`mv "$OLD" "$APP"`));
});

test("refuses unsafe inputs", () => {
  expect(() => swapScript({ ...input, appPid: 1 })).toThrow();
  expect(() => swapScript({ ...input, appId: `x"; rm -rf /` })).toThrow();
  expect(() => swapScript({ ...input, sha: "abc" })).toThrow();
  expect(() => swapScript({ ...input, appBundle: "relative/Aftermath.app" })).toThrow();
  expect(() => swapScript({ ...input, newBundle: input.appBundle })).toThrow();
});

test("end to end with stubs: swaps, sees the marker, exits 0; without it rolls back", () => {
  const dir = spawnSync("mktemp", ["-d"], { encoding: "utf8" }).stdout.trim();
  const bin = `${dir}/bin`;
  const setup = [
    `mkdir -p "${bin}" "${dir}/Cur.app/Contents/MacOS" "${dir}/New.app/Contents/MacOS"`,
    `echo old > "${dir}/Cur.app/v"`,
    `echo new > "${dir}/New.app/v"`,
    // osascript/open/pgrep/pkill stubs; `open` writes the marker only in the healthy run.
    `printf '#!/bin/sh\\nexit 0\\n' > "${bin}/osascript"`,
    `printf '#!/bin/sh\\nexit 1\\n' > "${bin}/pgrep"`,
    `printf '#!/bin/sh\\nexit 0\\n' > "${bin}/pkill"`,
    `printf '#!/bin/sh\\necho "$1" >> "${dir}/opened"\\n[ -f "${dir}/healthy-mode" ] && printf %%s ${SHA} > "${dir}/marker"\\nexit 0\\n' > "${bin}/open"`,
    `chmod +x "${bin}"/*`,
  ].join(" && ");
  expect(spawnSync("/bin/sh", ["-c", setup]).status).toBe(0);
  const scriptFor = () =>
    swapScript({
      ...input,
      appBundle: `${dir}/Cur.app`,
      newBundle: `${dir}/New.app`,
      // A pid that is certainly gone.
      appPid: 999_999,
      healthyMarker: `${dir}/marker`,
      badShasFile: `${dir}/bad`,
      logFile: `${dir}/log`,
      healthTimeoutS: 2,
    });
  const env = { PATH: `${bin}:/usr/bin:/bin` };

  spawnSync("/bin/sh", ["-c", `touch "${dir}/healthy-mode"`]);
  const ok = spawnSync("/bin/bash", ["-c", scriptFor()], { env, encoding: "utf8" });
  expect(ok.status, spawnSync("cat", [`${dir}/log`], { encoding: "utf8" }).stdout).toBe(0);
  expect(spawnSync("cat", [`${dir}/Cur.app/v`], { encoding: "utf8" }).stdout).toBe("new\n");
  expect(spawnSync("cat", [`${dir}/Cur.app.old/v`], { encoding: "utf8" }).stdout).toBe("old\n");

  // Second swap, unhealthy: back to what ran before it ("new"), sha marked bad.
  spawnSync("/bin/sh", ["-c", `rm "${dir}/healthy-mode" && echo newer > "${dir}/New.app/v"`]);
  const bad = spawnSync("/bin/bash", ["-c", scriptFor()], { env, encoding: "utf8" });
  expect(bad.status).toBe(1);
  expect(spawnSync("cat", [`${dir}/Cur.app/v`], { encoding: "utf8" }).stdout).toBe("new\n");
  expect(spawnSync("cat", [`${dir}/bad`], { encoding: "utf8" }).stdout).toBe(`${SHA}\n`);
  expect(spawnSync("cat", [`${dir}/log`], { encoding: "utf8" }).stdout).toContain("rolling back");
  spawnSync("rm", ["-rf", dir]);
}, 30_000);

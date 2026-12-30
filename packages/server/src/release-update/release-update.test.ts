import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import type { ReleaseUpdateView } from "@aftermath/contracts";
import { makeReleaseUpdater } from "./release-update.js";
import { RELEASES_REPO, RELEASES_URL, zipNameOf } from "./releases.js";
import { shQuote, swapScript } from "./swap-script.js";
import { DEVELOPER_ID_REQUIREMENT, parseSha256File, type Run, verifyRelease } from "./verify.js";

/*
 * Release updates: the check, the owner's consent, the download's verification and its refusal,
 * the wait for an idle board, and the swap. GitHub, codesign, ditto and plutil are stand-ins: the
 * tests drive what each answers.
 */

const DL = `https://github.com/${RELEASES_REPO}/releases/download`;
const ZIP_BYTES = Buffer.from("pretend this is Aftermath-0.2.0-arm64.zip");
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

const release = (version: string, over: Record<string, unknown> = {}) => ({
  tag_name: `v${version}`,
  draft: false,
  prerelease: false,
  assets: [
    { name: zipNameOf(version), browser_download_url: `${DL}/v${version}/${zipNameOf(version)}` },
    { name: `${zipNameOf(version)}.sha256`, browser_download_url: `${DL}/v${version}/${zipNameOf(version)}.sha256` },
  ],
  ...over,
});

interface Tools {
  /** codesign --verify's exit code (0: Aftermath's Developer ID). */
  verifyCode: number;
  team: string;
  identifier: string;
  plistVersion: string;
  calls: string[];
}

/** ditto unpacks an `Aftermath.app` dir; codesign and plutil answer from `t`. */
const fakeRun =
  (t: Tools): Run =>
  async (cmd, args) => {
    t.calls.push(`${cmd} ${args.join(" ")}`);
    if (cmd === "ditto") {
      mkdirSync(join(args.at(-1)!, "Aftermath.app/Contents"), { recursive: true });
      return { code: 0, output: "" };
    }
    if (cmd === "codesign" && args[0] === "--verify") {
      return t.verifyCode === 0 ? { code: 0, output: "" } : { code: t.verifyCode, output: "test-requirement: code failed to satisfy specified code requirement(s)" };
    }
    if (cmd === "codesign") return { code: 0, output: `Executable=/x\nIdentifier=${t.identifier}\nTeamIdentifier=${t.team}\n` };
    if (cmd === "plutil" && args[1] === "CFBundleIdentifier") return { code: 0, output: `${t.identifier}\n` };
    if (cmd === "plutil") return { code: 0, output: `${t.plistVersion}\n` };
    return { code: 1, output: `unexpected ${cmd}` };
  };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "release-update-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const tools = (over: Partial<Tools> = {}): Tools => ({
  verifyCode: 0,
  team: "W2PV8U8APL",
  identifier: "co.getaftermath",
  plistVersion: "0.2.0",
  calls: [],
  ...over,
});

const world = (o: { releases?: unknown; zip?: Buffer; shaFile?: string; tools?: Tools; live?: { runs: number } } = {}) => {
  const t = o.tools ?? tools();
  const zip = o.zip ?? ZIP_BYTES;
  const shaFile = o.shaFile ?? `${sha(ZIP_BYTES)}  ${zipNameOf("0.2.0")}\n`;
  const views: ReleaseUpdateView[] = [];
  const holds: boolean[] = [];
  const swaps: string[] = [];
  const fetched: string[] = [];
  const live = o.live ?? { runs: 0 };
  const fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    fetched.push(url);
    if (url === RELEASES_URL) return new Response(JSON.stringify(o.releases ?? [release("0.2.0"), release("0.1.0")]));
    if (url.endsWith(".zip")) return new Response(new Uint8Array(zip));
    if (url.endsWith(".sha256")) return new Response(shaFile);
    return new Response("not found", { status: 404 });
  }) as typeof globalThis.fetch;
  const updater = makeReleaseUpdater({
    launch: { appBundle: "/Applications/Aftermath.app", appPid: 4242, selfUpdate: true },
    dataDir: dir,
    version: "0.1.0",
    fetch,
    run: fakeRun(t),
    liveRuns: () => live.runs,
    mergeInFlight: () => false,
    holdDispatch: async (on) => {
      holds.push(on);
    },
    publish: async (v) => {
      views.push(v);
    },
    startSwap: (script) => swaps.push(script),
    log: () => {},
    now: () => 1_000,
    manual: true,
    idlePollMs: 20,
  });
  return { updater, views, holds, swaps, fetched, tools: t };
};

describe("check", () => {
  test("a newer published release: available, with the version", async () => {
    const w = world();
    await w.updater.check();
    expect(w.updater.view()).toEqual({ state: "available", version: "0.2.0", checkedAt: 1_000 });
  });

  test("no newer release: idle, with the check's time", async () => {
    const w = world({ releases: [release("0.1.0"), release("0.3.0", { draft: true }), release("0.4.0", { prerelease: true })] });
    await w.updater.check();
    expect(w.updater.view()).toEqual({ state: "idle", checkedAt: 1_000 });
  });

  test("the running app writes its healthy marker (its version) at boot", () => {
    world();
    expect(readFileSync(join(dir, "release-update/healthy"), "utf8")).toBe("0.1.0");
  });

  test("a version that rolled back is not offered again", async () => {
    mkdirSync(join(dir, "release-update"), { recursive: true });
    writeFileSync(join(dir, "release-update/bad-versions"), "0.2.0\n");
    const w = world();
    await w.updater.check();
    expect(w.updater.view().state).toBe("idle");
  });
});

describe("install", () => {
  test("nothing without an update: no download", async () => {
    const w = world({ releases: [] });
    await w.updater.check();
    await w.updater.download();
    await w.updater.install();
    expect(w.fetched.filter((u) => u.endsWith(".zip"))).toEqual([]);
    expect(w.swaps).toEqual([]);
  });

  test("downloads by itself and verifies the signature against the Developer ID requirement, then on the owner's Restart holds the board and swaps", async () => {
    const w = world();
    await w.updater.check();
    await w.updater.download();
    await w.updater.install();
    expect(w.views.map((v) => v.state)).toEqual(["available", "downloading", "available", "installing"]);
    expect(w.tools.calls).toContainEqual(expect.stringContaining(`codesign --verify --deep --strict -R =${DEVELOPER_ID_REQUIREMENT}`));
    expect(w.holds).toEqual([true]);
    expect(w.swaps).toHaveLength(1);
    const script = readFileSync(w.swaps[0]!, "utf8");
    expect(script).toContain("VERSION='0.2.0'");
    expect(script).toContain("APP='/Applications/Aftermath.app'");
    expect(script).toContain(`NEW='${join(dir, "release-update/0.2.0/app/Aftermath.app")}'`);
  });

  test("never mid-run: verified, then it waits until no card runs", async () => {
    const live = { runs: 1 };
    const w = world({ live });
    await w.updater.check();
    await w.updater.download();
    const done = w.updater.install();
    await expect.poll(() => w.updater.view().state).toBe("waiting");
    expect(w.swaps).toEqual([]);
    expect(w.holds).toEqual([]);
    live.runs = 0;
    await expect.poll(() => w.swaps.length).toBe(1);
    await done;
    expect(w.updater.view().state).toBe("installing");
  });

  test("a tampered download (its SHA-256 differs) is refused: failed, nothing installed", async () => {
    const w = world({ zip: Buffer.from("tampered bytes") });
    await w.updater.check();
    await w.updater.download();
    expect(w.updater.view()).toMatchObject({ state: "failed", version: "0.2.0", cause: "verify", message: expect.stringContaining("SHA-256") });
    expect(w.swaps).toEqual([]);
    expect(w.holds).toEqual([]);
    expect(existsSync(join(dir, "release-update/0.2.0"))).toBe(false);
  });

  test("a wrong signature (not Aftermath's Developer ID) is refused, and a check leaves it so", async () => {
    const w = world({ tools: tools({ verifyCode: 3 }) });
    await w.updater.check();
    await w.updater.download();
    expect(w.updater.view()).toMatchObject({ state: "failed", message: expect.stringContaining("Developer ID") });
    await w.updater.check();
    expect(w.updater.view().state).toBe("failed");
    expect(w.swaps).toEqual([]);
  });

  test("Try again after a failure downloads; it restarts only on the next click", async () => {
    const t = tools({ verifyCode: 3 });
    const w = world({ tools: t });
    await w.updater.check();
    await w.updater.download();
    t.verifyCode = 0;
    await w.updater.install();
    expect(w.updater.view()).toMatchObject({ state: "available", downloaded: true });
    expect(w.swaps).toEqual([]);
    await w.updater.install();
    expect(w.swaps).toHaveLength(1);
  });

  test("a download from an earlier launch is verified again, not fetched; another version's is removed", async () => {
    const first = world();
    await first.updater.check();
    await first.updater.download();
    mkdirSync(join(dir, "release-update/0.1.5"));
    const next = world();
    await next.updater.check();
    await next.updater.download();
    expect(next.updater.view()).toEqual({ state: "available", version: "0.2.0", checkedAt: 1_000, downloaded: true });
    expect(next.fetched).toEqual([RELEASES_URL]);
    expect(existsSync(join(dir, "release-update/0.1.5"))).toBe(false);
    // Changed on disk since: fetched again.
    writeFileSync(join(dir, "release-update/0.2.0", zipNameOf("0.2.0")), "changed");
    const third = world();
    await third.updater.check();
    await third.updater.download();
    expect(third.fetched).toHaveLength(3);
    expect(third.updater.view().downloaded).toBe(true);
  });
});

describe("verifyRelease", () => {
  const verify = (t: Tools, sha256Text = `${sha(ZIP_BYTES)}  ${zipNameOf("0.2.0")}\n`, zipDigest = sha(ZIP_BYTES)) => {
    const extractDir = join(dir, "x");
    mkdirSync(extractDir, { recursive: true });
    return verifyRelease({ zipPath: join(dir, "z.zip"), zipName: zipNameOf("0.2.0"), zipDigest, sha256Text, version: "0.2.0", extractDir, run: fakeRun(t) });
  };

  test("Aftermath's signed release passes", async () => {
    expect(await verify(tools())).toEqual({ ok: true, app: join(dir, "x/Aftermath.app") });
  });

  test.each([
    ["another team", { team: "ABCDE12345" }, "team"],
    ["another bundle id", { identifier: "com.example.app" }, "co.getaftermath"],
    ["an older release renamed", { plistVersion: "0.1.0" }, "version 0.1.0"],
    ["a failing signature", { verifyCode: 1 }, "Developer ID"],
  ] as const)("refused: %s", async (_name, over, reason) => {
    const r = await verify(tools(over));
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.reason).toContain(reason);
  });

  test("refused before unpacking when the digest is missing or differs", async () => {
    const t = tools();
    expect((await verify(t, "no digest here")).ok).toBe(false);
    expect((await verify(t, undefined, "0".repeat(64))).ok).toBe(false);
    expect(t.calls).toEqual([]);
  });

  test("the .sha256 file: shasum's line, or the bare digest", () => {
    const d = "A".repeat(64);
    expect(parseSha256File(`${d}  Aftermath-0.2.0-arm64.zip\n`, "Aftermath-0.2.0-arm64.zip")).toBe(d.toLowerCase());
    expect(parseSha256File(`${d}\n`, "Aftermath-0.2.0-arm64.zip")).toBe(d.toLowerCase());
    expect(parseSha256File(`${d}  other.zip\n`, "Aftermath-0.2.0-arm64.zip")).toBeNull();
  });
});

describe("swapScript", () => {
  const input = {
    appBundle: "/Applications/Aftermath.app",
    newBundle: "/data/release-update/0.2.0/app/Aftermath.app",
    downloadDir: "/data/release-update/0.2.0",
    appPid: 4242,
    appIds: ["co.getaftermath"],
    healthyMarker: "/data/release-update/healthy",
    badVersionsFile: "/data/release-update/bad-versions",
    version: "0.2.0",
    logFile: "/Users/x/Library/Logs/aftermath-update.log",
    codesignRequirement: DEVELOPER_ID_REQUIREMENT,
  };

  test("quits by bundle id, swaps, waits for the healthy version, rolls back otherwise", () => {
    const s = swapScript(input);
    expect(s).toContain(`osascript -e 'tell application id "co.getaftermath" to quit'`);
    expect(s).toContain('ditto "$NEW" "$APP"');
    expect(s).toContain('[ "$(cat "$MARKER")" = "$VERSION" ]');
    expect(s).toContain('echo "$VERSION" >> "$BAD"');
  });

  test("refuses unsafe input", () => {
    expect(() => swapScript({ ...input, version: "0.2.0; rm -rf /" })).toThrow();
    expect(() => swapScript({ ...input, appPid: 1 })).toThrow();
    expect(() => swapScript({ ...input, newBundle: "relative/Aftermath.app" })).toThrow();
    expect(() => swapScript({ ...input, newBundle: input.appBundle })).toThrow();
  });

  test("shQuote survives quotes, spaces and $", () => {
    for (const s of ["plain", "a b", "it's", '$HOME `x` "q"', "'"]) {
      const r = spawnSync("/bin/sh", ["-c", `printf %s ${shQuote(s)}`], { encoding: "utf8" });
      expect(r.stdout).toBe(s);
    }
  });

  test("paths with spaces and an apostrophe are quoted, and the script is valid bash", () => {
    const s = swapScript({ ...input, appBundle: "/Applications/My Apps/Aftermath's.app" });
    expect(s).toContain(`APP='/Applications/My Apps/Aftermath'\\''s.app'`);
    expect(s).toContain(`OLD='/Applications/My Apps/Aftermath'\\''s.app.old'`);
    // Every use of a path goes through its quoted variable.
    expect(s).not.toMatch(/mv \$APP|ditto \$NEW|open \$APP|signed \$/);
    const r = spawnSync("/bin/bash", ["-n"], { input: s, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
  });

  test("checks the signature again before quitting the app and after the copy, before opening it", () => {
    const s = swapScript(input);
    expect(s).toContain(`REQ=${shQuote(`=${DEVELOPER_ID_REQUIREMENT}`)}`);
    const before = s.indexOf('if ! signed "$NEW"');
    const quit = s.indexOf("osascript");
    const copy = s.indexOf('ditto "$NEW" "$APP"');
    const after = s.indexOf('if ! signed "$APP"');
    const open = s.indexOf('log "installed $VERSION: opening"');
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThan(quit);
    expect(after).toBeGreaterThan(copy);
    expect(after).toBeLessThan(open);
  });

  test("end to end with stubs: a bundle failing the re-check leaves the app alone; a good one swaps", () => {
    const dir = mkdtempSync(join(tmpdir(), "swap-script-"));
    const read = (file: string) => readFileSync(join(dir, file), "utf8");
    const bin = `${dir}/bin`;
    const setup = [
      `mkdir -p "${bin}" "${dir}/Cur.app/Contents/MacOS" "${dir}/dl/New.app/Contents/MacOS"`,
      `echo old > "${dir}/Cur.app/v"`,
      `echo new > "${dir}/dl/New.app/v"`,
      `printf '#!/bin/sh\\nexit 0\\n' > "${bin}/osascript"`,
      `printf '#!/bin/sh\\nexit 1\\n' > "${bin}/pgrep"`,
      `printf '#!/bin/sh\\nexit 0\\n' > "${bin}/pkill"`,
      // codesign fails while the bad-sig file exists.
      `printf '#!/bin/sh\\n[ -f "${dir}/bad-sig" ] && exit 1\\nexit 0\\n' > "${bin}/codesign"`,
      `printf '#!/bin/sh\\nprintf %%s 0.2.0 > "${dir}/marker"\\nexit 0\\n' > "${bin}/open"`,
      `chmod +x "${bin}"/*`,
    ].join(" && ");
    expect(spawnSync("/bin/sh", ["-c", setup]).status).toBe(0);
    const script = swapScript({
      ...input,
      appBundle: `${dir}/Cur.app`,
      newBundle: `${dir}/dl/New.app`,
      downloadDir: `${dir}/dl`,
      appPid: 999_999,
      healthyMarker: `${dir}/marker`,
      badVersionsFile: `${dir}/bad`,
      logFile: `${dir}/log`,
      healthTimeoutS: 2,
    });
    const env = { PATH: `${bin}:/usr/bin:/bin` };
    try {
      writeFileSync(join(dir, "bad-sig"), "");
      const refused = spawnSync("/bin/bash", ["-c", script], { env, encoding: "utf8" });
      expect(refused.status).toBe(1);
      expect(read("Cur.app/v")).toBe("old\n");
      expect(read("bad")).toBe("0.2.0\n");
      expect(existsSync(join(dir, "dl"))).toBe(false);

      rmSync(join(dir, "bad-sig"));
      rmSync(join(dir, "bad"));
      spawnSync("/bin/sh", ["-c", `mkdir -p "${dir}/dl/New.app" && echo new > "${dir}/dl/New.app/v"`]);
      const ok = spawnSync("/bin/bash", ["-c", script], { env, encoding: "utf8" });
      expect(ok.status, read("log")).toBe(0);
      expect(read("Cur.app/v")).toBe("new\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

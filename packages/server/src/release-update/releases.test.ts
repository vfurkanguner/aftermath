import { describe, expect, test } from "vite-plus/test";
import { compareVersions, installerOf, parseVersion, pickRelease, RELEASES_REPO, zipNameOf } from "./releases.js";

const DL = `https://github.com/${RELEASES_REPO}/releases/download`;

const release = (version: string, over: Record<string, unknown> = {}) => ({
  tag_name: `v${version}`,
  draft: false,
  prerelease: false,
  assets: [
    { name: zipNameOf(version), browser_download_url: `${DL}/v${version}/${zipNameOf(version)}` },
    { name: `${zipNameOf(version)}.sha256`, browser_download_url: `${DL}/v${version}/${zipNameOf(version)}.sha256` },
    { name: `Aftermath-${version}-arm64.dmg`, browser_download_url: `${DL}/v${version}/Aftermath-${version}-arm64.dmg` },
  ],
  ...over,
});

describe("version compare", () => {
  test.each([
    ["0.1.0", "0.2.0", -1],
    ["0.2.0", "0.1.0", 1],
    ["1.0.0", "1.0.0", 0],
    ["v1.0.0", "1.0.0", 0],
    ["0.10.0", "0.9.9", 1],
    ["1.2.10", "1.2.9", 1],
    ["2.0.0", "10.0.0", -1],
  ])("%s vs %s", (a, b, sign) => {
    expect(Math.sign(compareVersions(a, b))).toBe(sign);
  });

  test("a prerelease or malformed version is not a plain version and sorts below one", () => {
    expect(parseVersion("1.2.3-beta.1")).toBeNull();
    expect(parseVersion("1.2")).toBeNull();
    expect(parseVersion("latest")).toBeNull();
    expect(compareVersions("garbage", "0.0.1")).toBeLessThan(0);
  });
});

describe("pickRelease", () => {
  test("off macOS: a release with that system's file counts, and is only announced", () => {
    const linux = release("0.3.0");
    const assets = [{ name: "Aftermath-0.3.0-x86_64.AppImage", browser_download_url: "https://example.com/a", size: 1 }];
    const only = { ...linux, assets } as typeof linux;
    expect(pickRelease([only], "0.2.0")).toBeNull();
    expect(pickRelease([only], "0.2.0", new Set(), installerOf(false, "x64"))?.version).toBe("0.3.0");
    expect(pickRelease([only], "0.2.0", new Set(), installerOf(false, "arm64"))).toBeNull();
    expect(pickRelease([only], "0.2.0", new Set(), installerOf(true, "x64"))).toBeNull();
    expect(pickRelease([{ ...linux, assets: [] } as typeof linux], "0.2.0", new Set(), installerOf(false, "x64"))).toBeNull();
  });

  test("the newest published release newer than the running app", () => {
    const picked = pickRelease([release("0.2.0"), release("0.3.0"), release("0.1.0")], "0.1.0");
    expect(picked).toEqual({
      version: "0.3.0",
      zipName: "Aftermath-0.3.0-arm64.zip",
      zipUrl: `${DL}/v0.3.0/Aftermath-0.3.0-arm64.zip`,
      sha256Url: `${DL}/v0.3.0/Aftermath-0.3.0-arm64.zip.sha256`,
    });
  });

  test("up to date: the same or an older release is no update", () => {
    expect(pickRelease([release("0.2.0"), release("0.1.0")], "0.2.0")).toBeNull();
    expect(pickRelease([], "0.2.0")).toBeNull();
  });

  test("drafts and prereleases are ignored", () => {
    const list = [release("0.9.0", { draft: true }), release("0.8.0", { prerelease: true }), release("0.3.0")];
    expect(pickRelease(list, "0.1.0")?.version).toBe("0.3.0");
    expect(pickRelease([release("0.9.0", { draft: true }), release("0.8.0", { prerelease: true })], "0.1.0")).toBeNull();
    // A missing flag is not "published".
    expect(pickRelease([release("0.9.0", { draft: undefined })], "0.1.0")).toBeNull();
    // A prerelease tag on a release not flagged as one.
    expect(pickRelease([release("0.9.0", { tag_name: "v0.9.0-rc.1" })], "0.1.0")).toBeNull();
  });

  test("a release without its zip or .sha256, or with links off GitHub, is skipped", () => {
    const noSha = release("0.4.0", { assets: [release("0.4.0").assets[0]] });
    const elsewhere = release("0.5.0", {
      assets: release("0.5.0").assets.map((a) => ({ ...a, browser_download_url: `https://evil.example/${a.name}` })),
    });
    expect(pickRelease([noSha, elsewhere, release("0.3.0")], "0.1.0")?.version).toBe("0.3.0");
  });

  test("a version that rolled back is not offered again", () => {
    expect(pickRelease([release("0.3.0"), release("0.2.0")], "0.1.0", new Set(["0.3.0"]))?.version).toBe("0.2.0");
  });

  test("not a list (an error body): no update", () => {
    expect(pickRelease({ message: "API rate limit exceeded" }, "0.1.0")).toBeNull();
  });
});

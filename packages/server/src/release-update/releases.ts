/*
 * Release updates (owner decision 2026-12-15): which GitHub Release, if any, is newer than the
 * running app. Pure: the updater fetches the list and hands it here.
 *
 * The release workflow (.github/workflows/release-mac.yml) attaches `Aftermath-<v>-arm64.zip` and
 * `Aftermath-<v>-arm64.zip.sha256` to the release of tag `v<v>`. Drafts and prereleases never count,
 * nor a release without both files or with a tag that is not a plain `v<major>.<minor>.<patch>`.
 */

import { RELEASES_REPO } from "@aftermath/contracts";

export { RELEASES_REPO };
export const RELEASES_URL = `https://api.github.com/repos/${RELEASES_REPO}/releases?per_page=30`;

const PLAIN = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;

/** `[major, minor, patch]` of a plain version (`1.2.3` or `v1.2.3`); a prerelease or anything else: null. */
export const parseVersion = (v: string): readonly [number, number, number] | null => {
  const m = PLAIN.exec(v.trim());
  return m === null ? null : [Number(m[1]), Number(m[2]), Number(m[3])];
};

/** Negative when a < b, 0 when equal, positive when a > b. An unparsable version sorts below every other. */
export const compareVersions = (a: string, b: string): number => {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (pa === null || pb === null) return (pa === null ? 0 : 1) - (pb === null ? 0 : 1);
  for (let i = 0; i < 3; i++) {
    const d = pa[i]! - pb[i]!;
    if (d !== 0) return d;
  }
  return 0;
};

/** The fields read from GitHub's release list (everything else is ignored). */
export interface GithubRelease {
  readonly tag_name?: unknown;
  readonly draft?: unknown;
  readonly prerelease?: unknown;
  readonly assets?: unknown;
}

export interface ReleaseCandidate {
  /** `1.2.3` (no `v`). */
  readonly version: string;
  readonly zipName: string;
  readonly zipUrl: string;
  readonly sha256Url: string;
}

/** The file this computer would install (scripts/package-linux.mjs, package-windows.mjs); a release without it is no update here. */
export const installerOf = (windows: boolean, arch: string): RegExp =>
  new RegExp(`-(?:${arch === "arm64" ? "arm64|aarch64" : "x64|x86_64|amd64"})\\.(?:${windows ? "exe" : "AppImage|deb"})$`);

export const zipNameOf = (version: string): string => `Aftermath-${version}-arm64.zip`;

const DOWNLOAD_PREFIX = `https://github.com/${RELEASES_REPO}/releases/download/`.toLowerCase();

const assetUrl = (assets: unknown, name: string): string | undefined => {
  if (!Array.isArray(assets)) return undefined;
  for (const a of assets as ReadonlyArray<Record<string, unknown>>) {
    const url = a?.browser_download_url;
    // Only GitHub's own download links: never a URL a release body could point elsewhere.
    if (a?.name === name && typeof url === "string" && url.toLowerCase().startsWith(DOWNLOAD_PREFIX)) {
      return url;
    }
  }
  return undefined;
};

/**
 * The newest published, non-prerelease release newer than `current` that carries its zip and its
 * .sha256, skipping `skip` (versions whose install rolled back). Null: up to date.
 */
export const pickRelease = (
  releases: unknown,
  current: string,
  skip: ReadonlySet<string> = new Set(),
  /** Off a Mac: a release with such a file counts, as the owner downloads it. */
  installer?: RegExp,
): ReleaseCandidate | null => {
  if (!Array.isArray(releases)) return null;
  let best: ReleaseCandidate | null = null;
  for (const r of releases as ReadonlyArray<GithubRelease>) {
    if (r === null || typeof r !== "object" || r.draft !== false || r.prerelease !== false) continue;
    if (typeof r.tag_name !== "string") continue;
    const parsed = parseVersion(r.tag_name);
    if (parsed === null || !r.tag_name.startsWith("v")) continue;
    const version = parsed.join(".");
    if (skip.has(version) || compareVersions(version, current) <= 0) continue;
    if (best !== null && compareVersions(version, best.version) <= 0) continue;
    if (installer !== undefined) {
      const has = Array.isArray(r.assets) && (r.assets as ReadonlyArray<{ readonly name?: unknown }>).some((a) => typeof a?.name === "string" && installer.test(a.name));
      if (has) best = { version, zipName: "", zipUrl: "", sha256Url: "" };
      continue;
    }
    const zipName = zipNameOf(version);
    const zipUrl = assetUrl(r.assets, zipName);
    const sha256Url = assetUrl(r.assets, `${zipName}.sha256`);
    if (zipUrl === undefined || sha256Url === undefined) continue;
    best = { version, zipName, zipUrl, sha256Url };
  }
  return best;
};

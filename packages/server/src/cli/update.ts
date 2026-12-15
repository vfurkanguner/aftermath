import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CliSettings, CliError } from "./config.js";
import { dockerRecreate, type ServiceManager } from "./service.js";
import type { System } from "./system.js";

/*
 * `aftermath update`: a new CLI and server from the release channel, or a new image for the Docker
 * service. Native: `<release url>/server-<channel>/latest.json` names the version and, per
 * platform, the tarball and its SHA-256; the tarball is checked, unpacked into
 * `<install root>/versions/<version>` and `current` is switched to it, then the service restarts.
 * The old version stays beside it. This is the own server's update only: the Mac app's
 * release update (packages/server/src/release-update) is never involved.
 */

export const DEFAULT_RELEASE_URL = "https://github.com/vfurkanguner/aftermath/releases/download";

export interface ReleaseAsset {
  readonly url: string;
  readonly sha256: string;
}

export interface ReleaseManifest {
  readonly version: string;
  readonly assets: Readonly<Record<string, ReleaseAsset>>;
}

export const platformKey = (platform: NodeJS.Platform, arch: string): string => `${platform}-${arch}`;

export const manifestUrl = (base: string, channel: string): string => `${base.replace(/\/+$/, "")}/server-${channel}/latest.json`;

const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;

export const parseManifest = (body: unknown): ReleaseManifest => {
  const m = body as Partial<ReleaseManifest> | null;
  if (m === null || typeof m !== "object" || typeof m.version !== "string" || !VERSION_RE.test(m.version) || typeof m.assets !== "object" || m.assets === null) {
    throw new CliError("the release manifest is not valid");
  }
  return m as ReleaseManifest;
};

/** The version of the install that runs this CLI (`<root>/current/VERSION`). */
export const installedVersion = (installRoot: string): string | undefined => {
  try {
    return readFileSync(join(installRoot, "current", "VERSION"), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
};

export interface UpdateOptions {
  readonly yes: boolean;
  readonly channel: string;
  readonly installRoot: string | undefined;
  readonly releaseUrl: string;
  readonly arch: string;
  /** The background service, when one is installed (restarted after the switch). */
  readonly service: ServiceManager | undefined;
}

const ask = async (sys: System, yes: boolean, question: string): Promise<boolean> => {
  if (yes) return true;
  const answer = await sys.confirm(question);
  if (answer === undefined) throw new CliError("no terminal to confirm on: pass --yes");
  return answer;
};

const resolveUrl = (url: string, manifest: string): string => (/^[a-z]+:\/\//.test(url) ? url : new URL(url, manifest).toString());

/** Reads a URL (http(s), or file:// for a local release, as the smoke test uses). */
const download = async (sys: System, url: string): Promise<Buffer> => {
  if (url.startsWith("file://")) return readFileSync(new URL(url));
  const res = await sys.fetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
  if (!res.ok) throw new CliError(`download failed: HTTP ${res.status} for ${url}`);
  return Buffer.from(await res.arrayBuffer());
};

export const updateNative = async (sys: System, o: UpdateOptions): Promise<string> => {
  if (o.installRoot === undefined) {
    throw new CliError("this aftermath was not installed by the install script (no AFTERMATH_INSTALL_ROOT): update it the way it was installed");
  }
  const url = manifestUrl(o.releaseUrl, o.channel);
  const manifest = parseManifest(JSON.parse((await download(sys, url)).toString("utf8")));
  const current = installedVersion(o.installRoot);
  if (current === manifest.version) return `aftermath ${current} is up to date (${o.channel})`;
  const asset = manifest.assets[platformKey(sys.platform, o.arch)];
  if (asset === undefined || typeof asset.url !== "string" || !/^[0-9a-f]{64}$/.test(asset.sha256)) {
    throw new CliError(`no ${o.channel} release for ${platformKey(sys.platform, o.arch)}`);
  }
  if (!(await ask(sys, o.yes, `Update aftermath ${current ?? "(unknown)"} → ${manifest.version} (${o.channel}) and restart the service?`))) return "update cancelled";
  const tarball = await download(sys, resolveUrl(asset.url, url));
  if (createHash("sha256").update(tarball).digest("hex") !== asset.sha256) throw new CliError("the download's SHA-256 does not match the manifest: nothing was changed");

  const versions = join(o.installRoot, "versions");
  const target = join(versions, manifest.version);
  const partial = `${target}.partial`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true });
  const file = join(versions, `.${manifest.version}.tar.gz`);
  writeFileSync(file, tarball, { mode: 0o600 });
  const tar = sys.run("tar", ["-xzf", file, "-C", partial]);
  rmSync(file, { force: true });
  if (tar.status !== 0) {
    rmSync(partial, { recursive: true, force: true });
    throw new CliError(`unpacking failed: ${tar.stderr.trim()}`);
  }
  if (!existsSync(join(partial, "dist", "cli.js"))) {
    rmSync(partial, { recursive: true, force: true });
    throw new CliError("the release holds no dist/cli.js: nothing was changed");
  }
  rmSync(target, { recursive: true, force: true });
  renameSync(partial, target);
  // `current` switches in one rename.
  const link = join(o.installRoot, "current");
  const next = join(o.installRoot, ".current.next");
  rmSync(next, { force: true });
  symlinkSync(join("versions", manifest.version), next);
  renameSync(next, link);
  const lines = [`aftermath ${current ?? "(unknown)"} → ${manifest.version}`];
  if (o.service !== undefined && o.service.state().installed) {
    o.service.restart();
    lines.push(`restarted the ${o.service.kind}`);
  }
  return lines.join("\n");
};

/**
 * The image to pull: a registry image (`ghcr.io/x/aftermath-host`) is tagged with the channel; a
 * local name (`aftermath-host`) or a digest is kept as it is.
 */
export const imageForChannel = (image: string, channel: string): string => {
  const slash = image.lastIndexOf("/");
  if (slash === -1 || image.includes("@")) return image;
  const colon = image.indexOf(":", slash);
  return `${colon === -1 ? image : image.slice(0, colon)}:${channel}`;
};

export const updateDocker = async (sys: System, settings: CliSettings, yes: boolean): Promise<{ readonly text: string; readonly settings: CliSettings }> => {
  const image = imageForChannel(settings.image, settings.channel);
  if (!(await ask(sys, yes, `Pull ${image} and recreate the container ${settings.container} (the volume ${settings.volume} is kept)?`))) {
    return { text: "update cancelled", settings };
  }
  const pull = sys.run("docker", ["pull", image], { timeoutMs: 30 * 60_000 });
  if (pull.status !== 0) {
    throw new CliError(
      `docker pull ${image} failed. A locally built image is updated by building it again (docker build -f infra/cloud-host/Dockerfile -t ${settings.image} .), then aftermath service restart`,
    );
  }
  const next = { ...settings, image };
  dockerRecreate(sys, next);
  return { text: `pulled ${image} and recreated ${settings.container}`, settings: next };
};

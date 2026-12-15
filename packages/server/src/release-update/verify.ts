import { existsSync } from "node:fs";
import { join } from "node:path";
import { APP_BUNDLE_ID, APP_TEAM_ID } from "@aftermath/contracts";

/*
 * Release updates: a downloaded release is installed only when it proves itself, never because of
 * where it came from. In order:
 *
 *   1. the zip's SHA-256 is the one in the release's `.sha256` file (a broken or swapped download);
 *   2. it unpacks (`ditto -x -k`) to exactly `Aftermath.app`;
 *   3. `codesign --verify --deep --strict` passes against Apple's Developer ID requirement for
 *      bundle id co.getaftermath and team W2PV8U8APL (a tampered bundle or anyone else's signature);
 *   4. its Info.plist says that bundle id and the release's version (no older release renamed).
 *
 * The SHA-256 comes over the same network as the zip, so it only catches damage: the signature is
 * what an attacker cannot forge. No secret is involved.
 */

export const APP_NAME = "Aftermath.app";

/**
 * Apple's Developer ID requirement (what Gatekeeper checks for a Developer ID app), narrowed to
 * Aftermath's bundle id and team: anchored at Apple's root, a Developer ID leaf (…6.1.13) under the
 * Developer ID intermediate (…6.2.6), issued to the team.
 */
export const DEVELOPER_ID_REQUIREMENT =
  `anchor apple generic and identifier "${APP_BUNDLE_ID}" and certificate 1[field.1.2.840.113635.100.6.2.6] exists ` +
  `and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${APP_TEAM_ID}"`;

export interface RunResult {
  readonly code: number | null;
  readonly output: string;
}

export type Run = (cmd: string, args: ReadonlyArray<string>) => Promise<RunResult>;

export type VerifyResult = { readonly ok: true; readonly app: string } | { readonly ok: false; readonly reason: string };

/** The digest a `shasum -a 256` line gives for `fileName` (`<hex>  <name>`, or the bare hex), lower case. */
export const parseSha256File = (text: string, fileName: string): string | null => {
  for (const line of text.split("\n")) {
    const m = /^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/.exec(line.trim());
    if (m === null) continue;
    if (m[2] === undefined || m[2].trim() === fileName) return m[1]!.toLowerCase();
  }
  return null;
};

const field = (output: string, key: string): string | undefined =>
  new RegExp(`^${key}=(.*)$`, "m").exec(output)?.[1]?.trim();

export const verifyRelease = async (i: {
  readonly zipPath: string;
  readonly zipName: string;
  /** The zip's SHA-256 as downloaded (hex). */
  readonly zipDigest: string;
  /** The release's `.sha256` file. */
  readonly sha256Text: string;
  readonly version: string;
  /** An empty directory the zip unpacks into. */
  readonly extractDir: string;
  readonly run: Run;
}): Promise<VerifyResult> => {
  const refuse = (reason: string): VerifyResult => ({ ok: false, reason });
  const expected = parseSha256File(i.sha256Text, i.zipName);
  if (expected === null) return refuse(`the release's .sha256 names no digest for ${i.zipName}`);
  if (i.zipDigest.toLowerCase() !== expected) return refuse(`${i.zipName} does not match the release's SHA-256`);

  const unzip = await i.run("ditto", ["-x", "-k", i.zipPath, i.extractDir]);
  if (unzip.code !== 0) return refuse(`${i.zipName} did not unpack: ${unzip.output.trim()}`);
  const app = join(i.extractDir, APP_NAME);
  if (!existsSync(app)) return refuse(`${i.zipName} holds no ${APP_NAME}`);

  const verify = await i.run("codesign", ["--verify", "--deep", "--strict", "-R", `=${DEVELOPER_ID_REQUIREMENT}`, app]);
  if (verify.code !== 0) return refuse(`the signature is not Aftermath's Developer ID (team ${APP_TEAM_ID}): ${verify.output.trim()}`);
  // The requirement already says so; the details are read back as a second line of defence.
  const details = await i.run("codesign", ["-dv", app]);
  if (details.code !== 0 || field(details.output, "Identifier") !== APP_BUNDLE_ID || field(details.output, "TeamIdentifier") !== APP_TEAM_ID) {
    return refuse(`the signature does not name ${APP_BUNDLE_ID} and team ${APP_TEAM_ID}`);
  }

  const plist = join(app, "Contents/Info.plist");
  const id = await i.run("plutil", ["-extract", "CFBundleIdentifier", "raw", plist]);
  if (id.code !== 0 || id.output.trim() !== APP_BUNDLE_ID) return refuse(`the bundle id is not ${APP_BUNDLE_ID}`);
  const version = await i.run("plutil", ["-extract", "CFBundleShortVersionString", "raw", plist]);
  if (version.code !== 0 || version.output.trim() !== i.version) {
    return refuse(`the app inside is version ${version.output.trim() || "(none)"}, not ${i.version}`);
  }
  return { ok: true, app };
};

// Release (2026-12-15): a v* tag runs .github/workflows/release-mac.yml on a macOS runner, which
// builds, signs, notarizes (App Store Connect API key) and staples Aftermath through
// `pnpm release:mac`, and attaches the DMG and zip to a draft GitHub Release. The workflow only
// runs on GitHub, so this spec checks what can be checked here: actionlint (with shellcheck when it
// is installed) passes on the file, the file keeps the card's guarantees, its env reaches the names
// scripts/release-mac.mjs reads, and the release script's own tests (the API-key path) pass.
// No Electron app runs.
//
// How this can fail (written before the test):
// - the workflow has a syntax, expression or shell error that GitHub would only report on a tag push;
// - an action is pinned to a moving tag instead of a commit, or the checkout is deep or keeps its token;
// - a secret is interpolated into a script (it would reach the log on `set -x` or an error) instead of env;
// - the build step's env names drift from the ones electron-builder.config.mjs reads, so CI notarizes
//   with the keychain profile (absent on a runner) or not at all;
// - a workflow_dispatch dry run publishes, or a release carries the zip uploaded to Apple;
// - the temporary keychain or the decoded key survives a failed run;
// - the release script's API-key notarization path regresses.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  APPLE_TEAM_ID_ENV,
  MAC_SIGN_IDENTITY_ENV,
  NOTARIZE_ENV,
  NOTARY_API_ISSUER_ENV,
  NOTARY_API_KEY_ENV,
  NOTARY_API_KEY_ID_ENV,
  NOTARY_PROFILE_ENV,
} from "../apps/desktop/electron-builder.config.mjs";
import { macOnlySpec } from "./helpers/platform";
import { repoRoot } from "./helpers/target";

macOnlySpec("release-mac-workflow.spec.ts");

const WORKFLOW = ".github/workflows/release-mac.yml";
const ACTIONLINT_VERSION = "1.7.12";
/** SHA-256 of rhysd/actionlint's release tarballs (its actionlint_1.7.12_checksums.txt). */
const ACTIONLINT_SHA256: Record<string, string> = {
  darwin_arm64: "aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f",
  darwin_amd64: "5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644",
  linux_amd64: "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8",
  linux_arm64: "325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6",
};

const workflowText = (): string => readFileSync(join(repoRoot, WORKFLOW), "utf8");

/** The job's steps, each as its own text block (the file's steps sit at six spaces, `- `). */
const stepsOf = (text: string): string[] => text.split(/\n(?= {6}- )/).slice(1);
const stepNamed = (text: string, name: string): string => {
  const step = stepsOf(text).find((s) => s.includes(`name: ${name}\n`));
  if (step === undefined) throw new Error(`${WORKFLOW} has no step named "${name}"`);
  return step;
};

/**
 * actionlint from PATH, else the pinned release, downloaded once into the user's cache and checked
 * against its published SHA-256 before it is kept.
 */
const actionlintBinary = async (): Promise<string> => {
  if (spawnSync("actionlint", ["-version"], { stdio: "ignore" }).status === 0) return "actionlint";
  const os = process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  const asset = `${os}_${arch}`;
  const dir = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "aftermath-e2e", `actionlint-${ACTIONLINT_VERSION}-${asset}`);
  const binary = join(dir, "actionlint");
  if (existsSync(binary)) return binary;
  const url = `https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION}/actionlint_${ACTIONLINT_VERSION}_${asset}.tar.gz`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`actionlint download ${url}: HTTP ${response.status}`);
  const tarball = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(tarball).digest("hex");
  if (digest !== ACTIONLINT_SHA256[asset]) throw new Error(`actionlint ${asset} tarball SHA-256 ${digest}, want ${ACTIONLINT_SHA256[asset]}`);
  mkdirSync(dir, { recursive: true });
  const archive = join(dir, "actionlint.tar.gz");
  writeFileSync(archive, tarball);
  const untar = spawnSync("tar", ["-xzf", archive, "-C", dir, "actionlint"], { encoding: "utf8" });
  if (untar.status !== 0) throw new Error(`tar: ${untar.stderr}`);
  chmodSync(join(dir, "actionlint"), 0o755);
  renameSync(join(dir, "actionlint"), binary);
  return binary;
};

test("release-workflow-passes-actionlint", async () => {
  test.setTimeout(120_000);
  expect(existsSync(join(repoRoot, WORKFLOW)), `${WORKFLOW} exists`).toBe(true);
  const actionlint = await actionlintBinary();
  const result = spawnSync(actionlint, ["-no-color", WORKFLOW], { cwd: repoRoot, encoding: "utf8" });
  expect(result.error).toBeUndefined();
  expect(`${result.stdout}${result.stderr}`.trim(), "actionlint findings").toBe("");
  expect(result.status).toBe(0);
});

test("release-workflow-triggers-pins-and-least-privilege", () => {
  const text = workflowText();
  // A v* tag publishes; workflow_dispatch is the dry run.
  expect(text).toMatch(/^on:\n {2}push:\n {4}tags: \["v\*"\]\n {2}workflow_dispatch:\n/m);
  // Read-only by default; only the release job may write (its draft release).
  expect(text).toMatch(/^permissions:\n {2}contents: read\n/m);
  expect(text).toMatch(/^ {4}permissions:\n {6}contents: write\n/m);
  // Apple silicon: release-mac.mjs refuses anything but darwin/arm64.
  expect(text).toMatch(/^ {4}runs-on: macos-1\d\b/m);

  // Every action is pinned to a commit, with its version in a comment.
  const uses = [...text.matchAll(/^\s+(?:- )?uses: (\S+)(.*)$/gm)];
  expect(uses.map((m) => m[1]!.split("@")[0])).toEqual(["actions/checkout", "pnpm/action-setup", "actions/setup-node"]);
  for (const [, ref, comment] of uses) {
    expect(ref, `${ref} is pinned to a commit`).toMatch(/@[0-9a-f]{40}$/);
    expect(comment, `${ref} names its version`).toMatch(/# v\d+\.\d+\.\d+/);
  }

  // A shallow checkout that keeps no token; pnpm cached.
  const checkout = stepsOf(text).find((s) => s.includes("uses: actions/checkout@"))!;
  expect(checkout).toMatch(/fetch-depth: 1\n/);
  expect(checkout).toMatch(/persist-credentials: false\n/);
  expect(stepsOf(text).find((s) => s.includes("uses: actions/setup-node@"))).toMatch(/cache: pnpm\n/);
});

test("release-workflow-secrets-reach-steps-only-through-env", () => {
  const text = workflowText();
  const secretLines = text.split("\n").filter((line) => line.includes("secrets."));
  expect(secretLines.length).toBeGreaterThan(0);
  // `NAME: ${{ secrets.NAME }}` under an env block, never inside a script.
  for (const line of secretLines) expect(line, "a secret is mapped to env, not interpolated").toMatch(/^ {10}[A-Z0-9_]+: \$\{\{ secrets\.[A-Z0-9_]+ \}\}$/);
  for (const step of stepsOf(text)) {
    const script = /\n {8}run: (?:\|\n)?([\s\S]*)$/.exec(step)?.[1] ?? "";
    expect(script, "no expression is interpolated into a script").not.toContain("${{");
  }
  // The certificate and the key are decoded below RUNNER_TEMP, never into the checkout.
  expect(stepNamed(text, "Import the signing certificate")).toContain('cert="$RUNNER_TEMP/');
  expect(stepNamed(text, "Secret file paths (outside the checkout)")).toContain("API_KEY_PATH=$RUNNER_TEMP/");
  // The throwaway keychain's password is random and masked.
  expect(stepNamed(text, "Import the signing certificate")).toMatch(/pw=\$\(openssl rand -hex \d+\)\n\s+echo "::add-mask::\$pw"/);
});

test("release-workflow-build-env-matches-what-the-release-script-reads", () => {
  const build = stepNamed(workflowText(), "Build, sign, notarize and staple");
  const env = Object.fromEntries([...build.matchAll(/^ {10}([A-Z0-9_]+): (.+)$/gm)].map((m) => [m[1]!, m[2]!.trim()]));
  expect(build).toMatch(/run: pnpm release:mac\n?$/);
  expect(env[NOTARIZE_ENV]).toBe('"1"');
  expect(env[MAC_SIGN_IDENTITY_ENV]).toBe("Developer ID Application");
  expect(env[APPLE_TEAM_ID_ENV]).toBe("${{ secrets.APPLE_TEAM_ID }}");
  // API-key notarization: the .p8's path (not its contents), its id and its issuer.
  expect(env[NOTARY_API_KEY_ENV]).toBe("${{ env.API_KEY_PATH }}");
  expect(env[NOTARY_API_KEY_ID_ENV]).toBe("${{ secrets.APPLE_API_KEY_ID }}");
  expect(env[NOTARY_API_ISSUER_ENV]).toBe("${{ secrets.APPLE_API_ISSUER_ID }}");
  // Never the local keychain profile: with an API key set, the script refuses one.
  expect(env[NOTARY_PROFILE_ENV]).toBeUndefined();
});

test("release-workflow-publishes-a-draft-only-on-tags-and-always-cleans-up", () => {
  const text = workflowText();
  const publish = stepNamed(text, "Attach to a draft release");
  expect(publish).toMatch(/if: github\.event_name == 'push'\n/);
  expect(publish).toContain("--draft");
  expect(publish).toContain("--verify-tag");
  for (const file of ["arm64.dmg", "arm64.dmg.sha256", "arm64.zip", "arm64.zip.sha256"]) expect(publish).toContain(`"$d/Aftermath-$v-${file}"`);
  // The zip uploaded to Apple (before stapling) is never shipped.
  expect(publish).not.toContain("notarize");
  // The tag is the app's version.
  expect(stepNamed(text, "Tag matches the app version")).toContain('[ "$TAG" = "v$version" ]');

  // A dry run (workflow_dispatch) publishes nothing: no other step talks to GitHub releases.
  const releaseSteps = stepsOf(text).filter((s) => /\bgh release\b/.test(s));
  expect(releaseSteps).toEqual([publish]);
  expect(stepNamed(text, "Dry run summary")).toMatch(/if: github\.event_name == 'workflow_dispatch'\n/);

  // The keychain and the decoded key go even when a step failed.
  const cleanup = stepsOf(text).at(-1)!;
  expect(cleanup).toMatch(/name: Remove the keychain and the key\n {8}if: always\(\)\n/);
  expect(cleanup).toContain('security delete-keychain "$KEYCHAIN_PATH"');
  expect(cleanup).toContain('rm -rf "$RUNNER_TEMP/aftermath-notary" "$RUNNER_TEMP/aftermath-cert.p12"');
});

test("release-script-api-key-notarization-tests-pass", () => {
  test.setTimeout(60_000);
  const result = spawnSync(process.execPath, ["--test", "scripts/release-mac.test.mjs"], { cwd: repoRoot, encoding: "utf8" });
  const out = `${result.stdout}${result.stderr}`;
  expect(result.status, out).toBe(0);
  expect(out).toContain("API key notarization (CI)");
  // The spec reporter (ℹ) or TAP (#), whichever node picks for a pipe.
  expect(out).toMatch(/(?:ℹ|#) fail 0\b/);
});

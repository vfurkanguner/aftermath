// node --test scripts/board-e2e/: the OSes a card's Test run needs, for the board's placement (AFT-631).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readTree, runnerOsFor } from "./needs-os.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "needs-os.mjs");
const SPECS = [
  { name: "phase-1.spec.ts", source: `test("boots", () => {});` },
  { name: "phase-6.spec.ts", source: `test("host", () => { getByTestId("toast-host"); });` },
  { name: "own-server-cli.spec.ts", source: `test("serve", () => { run("aftermath serve"); });` },
  { name: "e2e-artifacts-untracked.spec.ts", source: `test("ignored", () => {});` },
];

test("a change that selects only Linux-capable specs may run on Linux", () => {
  const r = runnerOsFor({ changed: [{ path: "e2e/own-server-cli.spec.ts", source: SPECS[2].source, patch: null }], specs: SPECS });
  assert.deepEqual(r.os, ["darwin", "linux"]);
});

test("a change that selects an Electron spec needs a Mac, and says which", () => {
  const changed = [{ path: "apps/web/src/shell/toast-host.tsx", source: `export const X = () => <div data-testid="toast-host" />;`, patch: null }];
  const r = runnerOsFor({ changed, specs: SPECS });
  assert.deepEqual(r.os, ["darwin"]);
  assert.match(r.why.join("\n"), /phase-6\.spec\.ts: needs macOS: launches the Electron app/);
});

test("a change calling for an Xcode check or the packaging check needs a Mac; the cloud host smoke does not", () => {
  const ios = runnerOsFor({ changed: [{ path: "apps/ios/Aftermath/App.swift", source: null, patch: null }], specs: SPECS });
  assert.deepEqual(ios.os, ["darwin"]);
  assert.ok(ios.why.some((w) => /xcodebuild\): needs macOS/.test(w)));
  const smoke = runnerOsFor({
    changed: [
      { path: "infra/cloud-host/smoke.sh", source: null, patch: null },
      { path: "e2e/own-server-cli.spec.ts", source: SPECS[2].source, patch: null },
    ],
    specs: SPECS,
  });
  assert.deepEqual(smoke.os, ["darwin", "linux"]);
});

test("a change that maps to no spec needs a Mac: the Mac run smokes with the app (review)", () => {
  // Electron main-process code, the seatbelt: nothing maps, so a Mac runs phase-1 (the app);
  // Linux would only run its git-ignore smoke and prove nothing about them.
  for (const path of ["apps/desktop/src/main.ts", "apps/desktop/src/zz-power.ts", "packages/server/src/sandbox/zz-seatbelt.ts"]) {
    const r = runnerOsFor({ changed: [{ path, source: "export const zzNewThing = 1;\n", patch: null }], specs: SPECS });
    assert.deepEqual(r.os, ["darwin"], path);
    assert.match(r.why.join("\n"), /phase-1\.spec\.ts \(the smoke set: nothing else maps\): needs macOS: launches the Electron app/, path);
  }
});

test("the CLI reads a card's tree against its base, and is the Mac's when it cannot tell", () => {
  const tree = mkdtempSync(join(tmpdir(), "needs-os-"));
  try {
    const git = (...args) => execFileSync("git", ["-C", tree, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    mkdirSync(join(tree, "e2e"));
    for (const s of SPECS) writeFileSync(join(tree, "e2e", s.name), s.source);
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(tree, "e2e", "own-server-cli.spec.ts"), `${SPECS[2].source}\ntest("pair", () => {});\n`);
    assert.equal(readTree(tree, base).changed.length, 1);
    const out = (args) => JSON.parse(spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" }).stdout.trim().split("\n").at(-1));
    assert.deepEqual(out(["--tree", tree, "--base", base]).os, ["darwin", "linux"]);
    writeFileSync(join(tree, "e2e", "phase-1.spec.ts"), `test("boots again", () => {});`);
    assert.deepEqual(out(["--tree", tree, "--base", base]).os, ["darwin"]);
    assert.deepEqual(out([]).os, ["darwin"]);
    assert.deepEqual(out(["--tree", tree, "--base", "not-a-sha"]).os, ["darwin"]);
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});

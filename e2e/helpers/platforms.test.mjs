// node --test e2e/helpers/: the e2e suite's platform declarations (AFT-631) stay true to the specs.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ELECTRON_APP_REASON,
  LINUX,
  LINUX_SPECS,
  MAC,
  MAC_SPECS,
  macOnlyTestSkipReason,
  platformSkipReason,
  specPlatform,
  specsNotFor,
} from "./platforms.mjs";

const E2E = join(dirname(fileURLToPath(import.meta.url)), "..");
const specs = [
  ...readdirSync(E2E).filter((f) => f.endsWith(".spec.ts")),
  ...readdirSync(join(E2E, "ios")).filter((f) => f.endsWith(".spec.ts")).map((f) => `ios/${f}`),
];
const source = (spec) => readFileSync(join(E2E, spec), "utf8");
/** What launching the Electron app (or the packaged one) looks like in a spec. */
const LAUNCHES_APP = /helpers\/(launch|packaged|phase\d+[\w-]*|board|live-[\w-]+)["']|_electron|launchApp\(|launchInstance\(/;

test("every declared spec exists, and none is declared twice", () => {
  for (const spec of [...Object.keys(LINUX_SPECS), ...Object.keys(MAC_SPECS)]) assert.ok(specs.includes(spec), `${spec} is a spec`);
  for (const spec of Object.keys(LINUX_SPECS)) assert.ok(!Object.hasOwn(MAC_SPECS, spec), `${spec} is in one list`);
});

test("a Linux-capable spec launches no Electron app", () => {
  for (const spec of Object.keys(LINUX_SPECS)) assert.doesNotMatch(source(spec), LAUNCHES_APP, spec);
});

test("a spec not declared is macOS only, as the Electron app's e2e", () => {
  assert.deepEqual(specPlatform("phase-1.spec.ts"), { os: [MAC], reason: ELECTRON_APP_REASON });
  assert.deepEqual(specPlatform("cloud-1-headless.spec.ts").os, [MAC, LINUX]);
  assert.deepEqual(specPlatform("ios/iphone-sim.spec.ts").os, [MAC]);
});

test("macOS runs every spec; Linux leaves out the Mac ones, with why", () => {
  assert.deepEqual(specsNotFor(specs, MAC), []);
  const notOnLinux = specsNotFor(specs, LINUX);
  assert.ok(notOnLinux.includes("phase-1.spec.ts"));
  assert.ok(notOnLinux.includes("release-mac-workflow.spec.ts"));
  assert.ok(notOnLinux.includes("ios/aftermathkit-anyfile.spec.ts"));
  assert.ok(!notOnLinux.includes("own-server-cli.spec.ts"));
  assert.equal(notOnLinux.length + Object.keys(LINUX_SPECS).length, specs.length);
  assert.equal(platformSkipReason("phase-1.spec.ts", MAC), null);
  assert.match(platformSkipReason("phase-1.spec.ts", LINUX), /^needs macOS: launches the Electron app .*not run on this Linux machine$/);
});

test("a Mac-only test of a Linux-capable spec is skipped off macOS only", () => {
  assert.equal(macOnlyTestSkipReason("powerLog", MAC), null);
  assert.match(macOnlyTestSkipReason("powerLog", LINUX), /^needs macOS: .*pmset/);
});

test("no spec checks the platform on its own: needs are declared in platforms.mjs", () => {
  const adHoc = /test\.skip\([^)]*process\.platform\s*[!=]==?\s*["'](darwin|linux)["']/;
  for (const spec of specs) assert.doesNotMatch(source(spec), adHoc, `${spec}: use needsMac / macOnlySpec (helpers/platform.ts)`);
});

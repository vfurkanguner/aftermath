// node --test scripts/app-identity.test.mjs
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { APP_HELPER_ID, APP_ID, COMPUTER_USE_BUNDLE_ID, IDENTITY_COPIES, identityMismatches } from "./app-identity.mjs";
import { APP_ID as BUILDER_APP_ID } from "../apps/desktop/electron-builder.config.mjs";
import { COMPUTER_USE_BUNDLE_ID as BUNDLED_COMPUTER_USE_ID } from "./bundle-computer-use.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("the release identity: co.getaftermath, its helper and its computer-use app follow", () => {
  assert.equal(APP_ID, "co.getaftermath");
  assert.equal(APP_HELPER_ID, "co.getaftermath.helper");
  assert.equal(COMPUTER_USE_BUNDLE_ID, "co.getaftermath.computer-use");
  assert.equal(BUILDER_APP_ID, APP_ID);
  assert.equal(BUNDLED_COMPUTER_USE_ID, COMPUTER_USE_BUNDLE_ID);
});

test("every copy in another language (contracts, the caller check, the computer-use plist) agrees", () => {
  assert.deepEqual(identityMismatches(ROOT), []);
});

test("a copy left on an old id is named", () => {
  const caller = IDENTITY_COPIES.find((c) => c.want === APP_HELPER_ID).file;
  const read = (file) => {
    if (file === caller) return 'let serverIdentifiers: Set<String> = ["local.aftermath.desktop.helper"]\nlet computerUseIdentifier = "co.getaftermath.computer-use"';
    if (file.endsWith(".ts")) return 'export const APP_BUNDLE_ID = "co.getaftermath";';
    return "<key>CFBundleIdentifier</key>\n  <string>co.getaftermath.computer-use</string>";
  };
  assert.deepEqual(identityMismatches(ROOT, read), [`${caller} has local.aftermath.desktop.helper, want co.getaftermath.helper`]);
});

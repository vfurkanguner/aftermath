// node --test scripts/signing.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseIdentity, codesignArg, codesignTimestampArg, isDeveloperId, LOCAL_IDENTITY_NAME, parseIdentities, SIGN_IDENTITY_ENV, signatureOf, teamIdentifierOf } from "./signing.mjs";

const DEV_ID = { hash: "A".repeat(40), name: "Developer ID Application: Furkan V (ABCDE12345)" };
const LOCAL = { hash: "B".repeat(40), name: LOCAL_IDENTITY_NAME };
const APPLE_DEV = { hash: "C".repeat(40), name: "Apple Development: furkan@example.com (XYZ)" };

test("parses `security find-identity -v -p codesigning`", () => {
  const out = [
    `  1) ${LOCAL.hash} "${LOCAL.name}"`,
    `  2) ${DEV_ID.hash} "${DEV_ID.name}"`,
    `  3) ${LOCAL.hash} "${LOCAL.name}"`,
    "     3 valid identities found",
  ].join("\n");
  assert.deepEqual(parseIdentities(out), [LOCAL, DEV_ID]);
  assert.deepEqual(parseIdentities("     0 valid identities found\n"), []);
});

test("without the env: Developer ID, then the local certificate, then ad hoc", () => {
  const dev = chooseIdentity({ env: {}, identities: [LOCAL, APPLE_DEV, DEV_ID] });
  assert.equal(dev.kind, "identity");
  assert.equal(dev.source, "developer-id");
  assert.equal(dev.builderIdentity, "Furkan V (ABCDE12345)");
  assert.equal(dev.timestamp, undefined);
  const local = chooseIdentity({ env: {}, identities: [APPLE_DEV, LOCAL] });
  assert.deepEqual(local, { kind: "identity", source: "local", hash: LOCAL.hash, name: LOCAL.name, builderIdentity: LOCAL.name, timestamp: "none" });
  assert.deepEqual(chooseIdentity({ env: {}, identities: [APPLE_DEV] }), { kind: "adhoc", source: "fallback" });
  assert.deepEqual(chooseIdentity({ env: {}, identities: [] }), { kind: "adhoc", source: "fallback" });
});

test("two valid identities with the chosen name are refused: the app and its helper must share one", () => {
  const again = { ...LOCAL, hash: "C".repeat(40) };
  assert.throws(() => chooseIdentity({ env: {}, identities: [LOCAL, again] }), /two valid code-signing identities are named/);
  assert.throws(() => chooseIdentity({ env: { [SIGN_IDENTITY_ENV]: LOCAL.name }, identities: [LOCAL, again] }), /two valid/);
});

test("the env picks ad hoc, a name, a part of one or a hash; an unknown one fails", () => {
  for (const v of ["-", "adhoc", "AdHoc"]) assert.deepEqual(chooseIdentity({ env: { [SIGN_IDENTITY_ENV]: v }, identities: [DEV_ID] }), { kind: "adhoc", source: "env" });
  assert.equal(chooseIdentity({ env: { [SIGN_IDENTITY_ENV]: LOCAL.name }, identities: [DEV_ID, LOCAL] }).hash, LOCAL.hash);
  assert.equal(chooseIdentity({ env: { [SIGN_IDENTITY_ENV]: "ABCDE12345" }, identities: [LOCAL, DEV_ID] }).hash, DEV_ID.hash);
  assert.equal(chooseIdentity({ env: { [SIGN_IDENTITY_ENV]: "b".repeat(40) }, identities: [DEV_ID, LOCAL] }).name, LOCAL.name);
  assert.throws(() => chooseIdentity({ env: { [SIGN_IDENTITY_ENV]: "Nobody" }, identities: [LOCAL] }), /no valid code-signing identity/);
  // Blank is as if unset.
  assert.equal(chooseIdentity({ env: { [SIGN_IDENTITY_ENV]: "  " }, identities: [LOCAL] }).source, "local");
});

test("codesign's --sign: the hash, or - for ad hoc", () => {
  assert.equal(codesignArg({ kind: "adhoc", source: "fallback" }), "-");
  assert.equal(codesignArg(chooseIdentity({ env: {}, identities: [LOCAL] })), LOCAL.hash);
});

test("reads how codesign -dvv says a file is signed", () => {
  assert.equal(signatureOf("Executable=/x\nIdentifier=local.aftermath.desktop\nSignature=adhoc\nTeamIdentifier=not set\n"), "adhoc");
  assert.equal(signatureOf(`Identifier=local.aftermath.desktop\nAuthority=${LOCAL.name}\nSigned Time=11 Dec 2026\n`), LOCAL.name);
  assert.equal(signatureOf(`Authority=${DEV_ID.name}\nAuthority=Developer ID Certification Authority\nAuthority=Apple Root CA\n`), DEV_ID.name);
  assert.equal(signatureOf("Identifier=x\n"), undefined);
});

const SOLDD = { hash: "D".repeat(40), name: "Developer ID Application: Example Co (TEAM123456)" };
const MAC_ENV = "AFTERMATH_MAC_SIGN_IDENTITY";

test("AFTERMATH_MAC_SIGN_IDENTITY names the identity, before the older AFTERMATH_SIGN_IDENTITY", () => {
  assert.equal(SIGN_IDENTITY_ENV, MAC_ENV);
  const both = chooseIdentity({ env: { [MAC_ENV]: SOLDD.name, AFTERMATH_SIGN_IDENTITY: "-" }, identities: [LOCAL, SOLDD] });
  assert.equal(both.hash, SOLDD.hash);
  assert.equal(both.builderIdentity, "Example Co (TEAM123456)");
  assert.equal(chooseIdentity({ env: { AFTERMATH_SIGN_IDENTITY: LOCAL.name }, identities: [SOLDD, LOCAL] }).hash, LOCAL.hash);
  assert.throws(() => chooseIdentity({ env: { [MAC_ENV]: "Nobody" }, identities: [LOCAL] }), /AFTERMATH_MAC_SIGN_IDENTITY=Nobody: no valid/);
});

test("APPLE_TEAM_ID: the identity must be that team's Developer ID", () => {
  // Unset identity: the team's Developer ID among others.
  const picked = chooseIdentity({ env: { APPLE_TEAM_ID: "TEAM123456" }, identities: [DEV_ID, LOCAL, SOLDD] });
  assert.equal(picked.hash, SOLDD.hash);
  assert.equal(picked.source, "developer-id");
  assert.equal(chooseIdentity({ env: { APPLE_TEAM_ID: "TEAM123456", [MAC_ENV]: "Example Co" }, identities: [SOLDD] }).hash, SOLDD.hash);
  assert.throws(() => chooseIdentity({ env: { APPLE_TEAM_ID: "TEAM123456" }, identities: [DEV_ID, LOCAL] }), /APPLE_TEAM_ID=TEAM123456: the signing identity is "Aftermath Local Signing"/);
  assert.throws(() => chooseIdentity({ env: { APPLE_TEAM_ID: "TEAM123456", [MAC_ENV]: DEV_ID.name }, identities: [DEV_ID, SOLDD] }), /not a "Developer ID Application: … \(TEAM123456\)"/);
  assert.throws(() => chooseIdentity({ env: { APPLE_TEAM_ID: "TEAM123456" }, identities: [] }), /the signing identity is ad hoc/);
  assert.throws(() => chooseIdentity({ env: { APPLE_TEAM_ID: "TEAM123456", [MAC_ENV]: "-" }, identities: [SOLDD] }), /an ad hoc signature has no team/);
});

test("helpers get Apple's secure time stamp only with a Developer ID", () => {
  assert.equal(codesignTimestampArg(chooseIdentity({ env: {}, identities: [SOLDD] })), "--timestamp");
  assert.equal(codesignTimestampArg(chooseIdentity({ env: {}, identities: [LOCAL] })), "--timestamp=none");
  assert.equal(codesignTimestampArg({ kind: "adhoc", source: "fallback" }), "--timestamp=none");
  assert.equal(isDeveloperId(chooseIdentity({ env: {}, identities: [LOCAL] })), false);
});

test("reads codesign -dvv's TeamIdentifier", () => {
  assert.equal(teamIdentifierOf("Authority=x\nTeamIdentifier=TEAM123456\n"), "TEAM123456");
  assert.equal(teamIdentifierOf("Signature=adhoc\nTeamIdentifier=not set\n"), undefined);
  assert.equal(teamIdentifierOf("Identifier=x\n"), undefined);
});

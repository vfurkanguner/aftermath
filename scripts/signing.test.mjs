// node --test scripts/signing.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseIdentity, codesignArg, LOCAL_IDENTITY_NAME, parseIdentities, SIGN_IDENTITY_ENV, signatureOf } from "./signing.mjs";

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

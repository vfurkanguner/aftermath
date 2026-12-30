import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSync } from "vite-plus";
import { hostOs, rewriteWords, targetOs, wordsFor } from "./os-words.mjs";

test("a Mac build is left as written", () => {
  assert.equal(wordsFor("mac", "Only on this Mac (⌘K)"), "Only on this Mac (⌘K)");
  assert.equal(targetOs({}), "mac");
  assert.throws(() => targetOs({ AFTERMATH_TARGET_OS: "beos" }));
  assert.equal(hostOs("win32"), "windows");
});

test("words", () => {
  const l = (s) => wordsFor("linux", s);
  assert.equal(l("This Mac"), "This computer");
  assert.equal(l("Your other Macs"), "Your other computers");
  assert.equal(l("this Mac's passkey"), "this computer's passkey");
  assert.equal(l("Show in Finder"), "Show in its folder");
  assert.equal(l("Stored in the macOS Keychain"), "Stored in the system keyring");
  assert.equal(l("Machine"), "Machine");
});

test("keys", () => {
  const l = (s) => wordsFor("linux", s);
  assert.equal(l("⌘"), "Ctrl");
  assert.equal(l("⌘⇧F"), "Ctrl+Shift+F");
  assert.equal(l("⇧⌘G"), "Ctrl+Shift+G");
  assert.equal(l("Send (⌘↩)"), "Send (Ctrl+↩)");
  assert.equal(l("hold ⌘ to open"), "hold Ctrl to open");
});

test("only texts change, never names, properties, imports or regular expressions", () => {
  const code = 'import x from "./Mac"; const Mac = { Mac: `on this Mac ${"⌘K"}` }; const r = /⌘Mac/u; f("Mac");';
  const out = rewriteWords("linux", code, (c) => parseSync("a.js", c).program);
  assert.equal(out, 'import x from "./Mac"; const Mac = { Mac: `on this computer ${"Ctrl+K"}` }; const r = /⌘Mac/u; f("computer");');
});

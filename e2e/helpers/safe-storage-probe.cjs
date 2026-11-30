// TEST-ONLY main-process probe (phase 14), loaded with `NODE_OPTIONS=--require <this file>` before
// the app's main runs. It replaces every method of Electron's `safeStorage` with a refusing
// counter: a call is counted on `globalThis.__aftermathSafeStorageCalls` and then throws, so the
// real Keychain is never reached even when the app under test is wrong. The test reads the count
// (expected 0 while the file-backed stand-in is set) and proves the counter counts with a control
// call of its own. Only Electron's main (`process.type === "browser"`) is touched: the same
// NODE_OPTIONS reaches the server's utility process and any node child, where this does nothing.
"use strict";

if (process.type === "browser") {
  const { safeStorage } = require("electron");
  const CALLS_GLOBAL = "__aftermathSafeStorageCalls";
  const MARK_GLOBAL = "__aftermathSafeStorageProbe";
  const calls = [];
  globalThis[CALLS_GLOBAL] = calls;
  const methods = [
    "isEncryptionAvailable",
    "isAsyncEncryptionAvailable",
    "encryptString",
    "decryptString",
    "encryptStringAsync",
    "decryptStringAsync",
    "setUsePlainTextEncryption",
    "getSelectedStorageBackend",
  ];
  const replaced = [];
  for (const name of methods) {
    if (typeof safeStorage[name] !== "function") continue;
    safeStorage[name] = () => {
      calls.push({ api: `safeStorage.${name}`, at: Date.now() });
      throw new Error(`safe-storage-probe: safeStorage.${name} refused (test stand-in expected)`);
    };
    replaced.push(name);
  }
  globalThis[MARK_GLOBAL] = { installed: true, replaced };
}

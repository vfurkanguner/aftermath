import { describe, expect, test } from "vite-plus/test";
import { COMPUTER_ACCESS_MAX_APPS, COMPUTER_ACTIONS, computerAccessApps, computerTierOf, tierAllows } from "./computer.js";

describe("computerTierOf", () => {
  test("browsers are read-only", () => {
    for (const id of ["com.apple.Safari", "com.google.Chrome", "com.google.Chrome.canary", "org.mozilla.firefox", "company.thebrowser.Browser", "com.brave.Browser"]) {
      expect(computerTierOf(id)).toBe("read");
    }
  });
  test("terminals and IDEs are click-only", () => {
    for (const id of ["com.apple.Terminal", "com.googlecode.iterm2", "com.mitchellh.ghostty", "com.microsoft.VSCode", "com.apple.dt.Xcode", "com.jetbrains.intellij", "dev.zed.Zed"]) {
      expect(computerTierOf(id)).toBe("click");
    }
  });
  test("script runners are read-only: one click on Run runs whatever their window holds", () => {
    for (const id of ["com.apple.ScriptEditor2", "com.apple.Automator", "com.apple.shortcuts", "com.latenightsw.ScriptDebugger8", "com.stairways.keyboardmaestro.editor", "org.hammerspoon.Hammerspoon"]) {
      expect(computerTierOf(id), id).toBe("read");
    }
  });
  test("other coding agents' apps are click-only: a typed prompt there runs commands", () => {
    for (const id of ["com.anthropic.claudefordesktop", "com.openai.chat", "com.openai.codex", "com.stablyai.desktop"]) {
      expect(computerTierOf(id), id).toBe("click");
    }
  });
  test("file managers and launchers are read-only: a double-click runs any file", () => {
    for (const id of ["com.apple.finder", "com.cocoatech.PathFinder", "com.binarynights.ForkLift-3"]) {
      expect(computerTierOf(id), id).toBe("read");
    }
  });
  test("other apps are full, without regard to case", () => {
    expect(computerTierOf("com.linear")).toBe("full");
    expect(computerTierOf("COM.APPLE.SAFARI")).toBe("read");
  });
  test("Aftermath itself, System Settings, the keychain and password managers are never granted", () => {
    for (const id of ["co.getaftermath", "co.getaftermath.helper", "co.getaftermath.computer-use", "local.aftermath.desktop", "com.github.Electron", "com.github.Electron.helper", "com.apple.systempreferences", "com.apple.keychainaccess", "com.apple.Passwords", "com.1password.1password"]) {
      expect(computerTierOf(id)).toBeNull();
    }
  });
  test("a prefix pattern does not match a longer word", () => {
    // `com.apple.dt.Xcode` is exact: a lookalike id is an ordinary (full) app, not click-only.
    expect(computerTierOf("com.apple.dt.XcodeHelper")).toBe("full");
    // Aftermath's own ids are `co.getaftermath` and `co.getaftermath.*`, not every id that starts so.
    expect(computerTierOf("co.getaftermathx")).toBe("full");
  });
});

describe("tierAllows", () => {
  test("read: screenshots only; click: and click/scroll; full: everything", () => {
    const allowed = (tier: "read" | "click" | "full") => COMPUTER_ACTIONS.filter((a) => tierAllows(tier, a));
    expect(allowed("read")).toEqual(["screenshot", "windows"]);
    // No right-click at the click tier: a context menu offers Paste, Services and Run.
    expect(allowed("click")).toEqual(["screenshot", "windows", "click", "scroll"]);
    expect(allowed("full")).toEqual([...COMPUTER_ACTIONS]);
  });
});

describe("computerAccessApps", () => {
  test("bundle ids, comma separated, deduplicated, junk dropped", () => {
    expect(computerAccessApps({ apps: " com.linear, com.linear ,not an id, COM.LINEAR,com.example.notes" })).toEqual(["com.linear", "com.example.notes"]);
    expect(computerAccessApps({ apps: ["com.linear", 3] })).toEqual(["com.linear"]);
    expect(computerAccessApps({})).toEqual([]);
    expect(computerAccessApps(null)).toEqual([]);
  });
  test("at most the cap", () => {
    const many = Array.from({ length: COMPUTER_ACCESS_MAX_APPS + 5 }, (_, i) => `com.example.app${i}`).join(",");
    expect(computerAccessApps({ apps: many })).toHaveLength(COMPUTER_ACCESS_MAX_APPS);
  });
});

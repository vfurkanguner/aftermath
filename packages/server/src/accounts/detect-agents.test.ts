import { MORE_AGENTS } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { detectAgents } from "./detect-agents.js";

/* Onboarding's agents on this Mac: a file check over the child PATH, plus Antigravity's app. */

const inputs = (executables: ReadonlyArray<string>, dirs: ReadonlyArray<string> = []) => ({
  pathDirs: ["/opt/homebrew/bin", "/Users/me/.local/bin"],
  home: "/Users/me",
  isExecutable: (p: string) => executables.includes(p),
  isDir: (p: string) => dirs.includes(p),
});

describe("detectAgents", () => {
  it("lists every agent in order, none found on an empty Mac", () => {
    expect(detectAgents(inputs([]))).toEqual([
      { id: "claude", found: false, path: null },
      { id: "codex", found: false, path: null },
      { id: "gemini", found: false, path: null },
      { id: "antigravity", found: false, path: null },
      { id: "muse", found: false, path: null },
      ...MORE_AGENTS.map((id) => ({ id, found: false, path: null })),
    ]);
  });

  it("finds a CLI in the first PATH dir that has it", () => {
    const found = detectAgents(inputs(["/Users/me/.local/bin/claude", "/opt/homebrew/bin/gemini", "/Users/me/.local/bin/gemini"]));
    expect(found.find((a) => a.id === "claude")).toEqual({ id: "claude", found: true, path: "/Users/me/.local/bin/claude" });
    expect(found.find((a) => a.id === "gemini")).toEqual({ id: "gemini", found: true, path: "/opt/homebrew/bin/gemini" });
    expect(found.find((a) => a.id === "codex")?.found).toBe(false);
  });

  it("finds the Muse CLI on the PATH", () => {
    const found = detectAgents(inputs(["/Users/me/.local/bin/muse"]));
    expect(found.find((a) => a.id === "muse")).toEqual({ id: "muse", found: true, path: "/Users/me/.local/bin/muse" });
  });

  it("finds a further agent by the command Aftermath runs it with", () => {
    const found = detectAgents(inputs(["/Users/me/.local/bin/kiro-cli", "/Users/me/.local/bin/pi"]));
    expect(found.find((a) => a.id === "kiro")).toEqual({ id: "kiro", found: true, path: "/Users/me/.local/bin/kiro-cli" });
    // Pi itself speaks no ACP: without its bridge there is nothing to run.
    expect(found.find((a) => a.id === "pi")?.found).toBe(false);
  });

  it("finds Antigravity's app in the owner's Applications when it has no command", () => {
    const found = detectAgents(inputs([], ["/Users/me/Applications/Antigravity.app"]));
    expect(found.find((a) => a.id === "antigravity")).toEqual({ id: "antigravity", found: true, path: "/Users/me/Applications/Antigravity.app" });
  });

  it("never counts an app bundle for a CLI-only agent", () => {
    const found = detectAgents(inputs([], ["/Applications/Codex.app"]));
    expect(found.find((a) => a.id === "codex")?.found).toBe(false);
  });

  it("finds Antigravity via its agy CLI binary", () => {
    const found = detectAgents(inputs(["/Users/me/.local/bin/agy"]));
    expect(found.find((a) => a.id === "antigravity")).toEqual({ id: "antigravity", found: true, path: "/Users/me/.local/bin/agy" });
  });

  it("falls back to Aftermath's bundled Claude binary when PATH has no claude", () => {
    const bundledClaude = "/Applications/Aftermath.app/Contents/Resources/app.asar.unpacked/claude";
    const found = detectAgents({
      ...inputs([bundledClaude]),
      bundled: { claude: bundledClaude },
    });
    expect(found.find((a) => a.id === "claude")).toEqual({ id: "claude", found: true, path: bundledClaude });
  });
});

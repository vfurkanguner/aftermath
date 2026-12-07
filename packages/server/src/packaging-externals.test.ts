import { describe, expect, it } from "vite-plus/test";
import { checkBundlingRule, matchesNoExternal, unbundledDependencies } from "../../../scripts/check-packaging-externals.mjs";

/**
 * The packaged app ships only `RUNTIME_EXTERNALS` beside the server bundle, so every server
 * dependency must be bundled (`ssr.noExternal`) or be one of them (2026-12-07: the MCP Apps proxy
 * imported `@modelcontextprotocol/sdk`, a runtime peer left external, and `npm run package` failed).
 */
describe("server bundling rule", () => {
  it("holds for this repository: every server dependency is bundled or a runtime external", async () => {
    expect(await checkBundlingRule()).toEqual([]);
  });

  const base = {
    dependencies: ["ws", "@anthropic-ai/sdk"],
    devDependencies: ["effect"],
    noExternal: ["effect", /^@modelcontextprotocol\//],
    imports: new Map<string, ReadonlyArray<string>>([["ws", ["src/a.ts"]], ["effect", ["src/b.ts"]]]),
    externals: ["ws"],
    peers: ["@anthropic-ai/sdk", "@modelcontextprotocol/sdk"],
  };

  it("passes when each dependency is external, bundled, or a peer the source never imports", () => {
    expect(unbundledDependencies(base)).toEqual([]);
  });

  it("fails a dependency that is neither in ssr.noExternal nor in RUNTIME_EXTERNALS", () => {
    const problems = unbundledDependencies({ ...base, dependencies: [...base.dependencies, "left-pad"] });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('"left-pad" is neither in ssr.noExternal');
  });

  it("fails a runtime peer the source imports unless it is bundled", () => {
    const imports = new Map([...base.imports, ["@anthropic-ai/sdk", ["src/mcp.ts"]]]);
    const problems = unbundledDependencies({ ...base, imports });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('"@anthropic-ai/sdk" is a runtime peer the source imports (src/mcp.ts)');
    // Bundled (the fix for @modelcontextprotocol/sdk): fine.
    expect(unbundledDependencies({ ...base, imports, noExternal: [...base.noExternal, /^@anthropic-ai\/sdk$/] })).toEqual([]);
  });

  it("fails a devDependency the source loads at run time that is not bundled", () => {
    const imports = new Map([...base.imports, ["kysely", ["src/db.ts"]]]);
    const problems = unbundledDependencies({ ...base, devDependencies: [...base.devDependencies, "kysely"], imports });
    expect(problems).toEqual(['server source imports "kysely" (src/db.ts), which is neither in ssr.noExternal nor in RUNTIME_EXTERNALS']);
  });

  it("matches noExternal like Vite: exact names, and regexps on the name or a subpath", () => {
    expect(matchesNoExternal(["effect"], "effect")).toBe(true);
    expect(matchesNoExternal(["effect"], "effects")).toBe(false);
    expect(matchesNoExternal([/^@modelcontextprotocol\//], "@modelcontextprotocol/sdk")).toBe(true);
    expect(matchesNoExternal([/^better-auth(\/|$)/], "better-auth")).toBe(true);
    expect(matchesNoExternal([/^better-auth(\/|$)/], "better-auth-x")).toBe(false);
  });
});

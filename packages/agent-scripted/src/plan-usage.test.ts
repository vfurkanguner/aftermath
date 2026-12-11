import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { makeScriptedAdapter, PLAN_USAGE_OVERRIDE_FILE } from "./index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const planUsageIn = (configDir: string) =>
  Effect.runPromiseExit(makeScriptedAdapter(configDir).planUsage!({ id: "a", kind: "claude", configDir }));

describe("the scripted plan usage override", () => {
  it("reports an account's own windows from its override file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scripted-plan-"));
    dirs.push(dir);
    writeFileSync(join(dir, PLAN_USAGE_OVERRIDE_FILE), JSON.stringify({ seven_day: 10 }));
    const exit = await planUsageIn(dir);
    expect(Exit.isSuccess(exit) && exit.value.windows.map((w) => [w.window, w.usedPct])).toEqual([["seven_day", 10]]);
  });

  it("a malformed override (a write caught halfway) is a typed AgentError, not a defect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scripted-plan-"));
    dirs.push(dir);
    writeFileSync(join(dir, PLAN_USAGE_OVERRIDE_FILE), '{"seven_day": 1');
    const exit = await planUsageIn(dir);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(Exit.isFailure(exit) && exit.cause.toString()).toContain("AgentError");
    expect(Exit.isFailure(exit) && Exit.hasDies(exit)).toBe(false);
  });
});

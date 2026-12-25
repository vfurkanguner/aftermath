import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { isRuleFile } from "../sandbox/policy.js";
import { reviewPrompt } from "./prompt.js";
import {
  cardRiskOf,
  cardRiskOfRow,
  changeRisk,
  changeRiskFrom,
  effectiveRisk,
  isArtifactPath,
  isRiskPolicyFile,
  matchesPattern,
  parseRiskPolicy,
  pathRisk,
  policyDirOf,
  parseStoredRisk,
  type RiskPolicy,
  reviewRiskSection,
  riskLine,
  strictFloorOf,
} from "./risk-policy.js";

const policy = (path: string, doc: unknown): RiskPolicy => {
  const parsed = parseRiskPolicy(path, JSON.stringify(doc));
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed;
};

describe("matchesPattern", () => {
  it.each([
    ["*.md", "README.md", true],
    ["*.md", "docs/guide/intro.md", true],
    ["*.md", "src/a.ts", false],
    ["docs", "docs/a/b.png", true],
    ["docs/", "docs/a.png", true],
    ["docs/", "docs", false],
    ["src/auth/**", "src/auth/login.ts", true],
    ["src/auth/**", "src/authz/login.ts", false],
    ["src/auth", "src/auth/deep/x.ts", true],
    ["/src/auth", "src/auth/x.ts", true],
    ["src/auth", "pkg/src/auth/x.ts", false],
    ["**/migrations/**", "packages/server/src/db/migrations/0001.ts", true],
    ["**/migrations.ts", "migrations.ts", true],
    ["src/*.ts", "src/a.ts", true],
    ["src/*.ts", "src/x/a.ts", false],
    ["*.{css,scss}", "apps/web/a.scss", true],
    ["a?.ts", "ab.ts", true],
    ["a?.ts", "a/.ts", false],
    ["file.ts", "src/file.ts", true],
    ["file.ts", "src/myfile.ts", false],
    ["a+b(c).ts", "a+b(c).ts", true],
  ])("%s on %s → %s", (pattern, path, expected) => {
    expect(matchesPattern(pattern, path)).toBe(expected);
  });
});

describe("parseRiskPolicy", () => {
  it("reads a full policy", () => {
    const p = parseRiskPolicy(
      "pkg/.aftermath-risk.json",
      JSON.stringify({
        default: "light",
        strictNeedsOwner: true,
        rules: [{ paths: "src/**", level: "strict", why: " core ", maxLines: 10 }],
      }),
    );
    expect(p).toEqual({
      dir: "pkg",
      defaultLevel: "light",
      strictNeedsOwner: true,
      rules: [{ paths: ["src/**"], level: "strict", why: "core", maxLines: 10 }],
    });
  });

  it.each([
    ["{", "not valid JSON"],
    ["[]", "not a JSON object"],
    [JSON.stringify({ default: "low" }), `"default" is not one of light, normal, strict`],
    [JSON.stringify({ strictNeedsOwner: "yes" }), `"strictNeedsOwner" is not true or false`],
    [JSON.stringify({ rules: {} }), `"rules" is not a list`],
    [JSON.stringify({ rules: [{ paths: [], level: "light" }] }), `rule 1: "paths" is not a list of patterns`],
    [JSON.stringify({ rules: [{ paths: ["a"], level: "x" }] }), `rule 1: "level" is not one of light, normal, strict`],
    [JSON.stringify({ rules: [{ paths: ["a"], level: "light", maxLines: -1 }] }), `rule 1: "maxLines" is not a whole number`],
  ])("refuses %s", (text, error) => {
    expect(parseRiskPolicy(".aftermath-risk.json", text)).toEqual({ path: ".aftermath-risk.json", error });
  });

  it("names the folder of nested files", () => {
    expect(policyDirOf(".aftermath-risk.json")).toBe("");
    expect(policyDirOf("a/b/.aftermath-risk.json")).toBe("a/b");
  });
});

describe("the policy file is a rule file (C0)", () => {
  it.each([".aftermath-risk.json", "packages/x/.aftermath-risk.json", "A/.Aftermath-Risk.json"])("%s", (path) => {
    expect(isRuleFile(path)).toBe(true);
    expect(isRiskPolicyFile(path)).toBe(true);
    expect(strictFloorOf(path)).toBe("the risk policy itself");
  });
});

describe("defaults without a policy", () => {
  it.each([
    ["README.md", "light", "docs only"],
    ["docs/arch/diagram.png", "light", "docs only"],
    ["packages/server/src/kanban/x.test.ts", "light", "tests only"],
    ["e2e/specs/board.spec.ts", "light", "tests only"],
    ["packages/server/src/kanban/engine.ts", "normal", "default"],
    ["CLAUDE.md", "strict", "a rule file"],
    ["sub/.claude/settings.json", "strict", "a rule file"],
  ])("%s → %s", (path, level, why) => {
    const r = pathRisk([], path, 10);
    expect(r.level).toBe(level);
    expect(r.why).toBe(why);
  });

  it.each([
    "packages/server/src/auth/session.ts",
    "infra/auth-worker/src/index.ts",
    "src/oauth.ts",
    "src/credentials.ts",
    "apps/web/src/billing/plan.tsx",
    "src/payments/stripe.ts",
    "docs/security.md",
    "src/secrets/store.ts",
    "src/user-data/export.ts",
    "src/auth/login.test.ts",
  ])("%s is always strict", (path) => {
    expect(pathRisk([], path, 1).level).toBe("strict");
  });

  it.each(["src/author.ts", "src/tokenizer.ts", "src/authoring/x.ts"])("%s is not sensitive", (path) => {
    expect(strictFloorOf(path)).toBeNull();
  });
});

describe("AFT-595: images and run artifacts never raise the level", () => {
  it.each([
    "e2e/screenshots/billing-paywall.png",
    "apps/web/src/billing/icons/card.svg",
    "e2e/artifacts/auth-flow/trace.zip",
    "e2e/artifacts/billing/report.json",
    "test-results/payments-checkout/video.webm",
    "playwright-report/auth/index.html",
    "e2e/reports/security-summary.html",
  ])("%s: no strict floor, light by default", (path) => {
    expect(isArtifactPath(path)).toBe(true);
    expect(strictFloorOf(path)).toBeNull();
    expect(pathRisk([], path, 10).level).toBe("light");
  });

  it.each([
    "src/reports/billing.ts",
    "apps/web/src/billing/plan.tsx",
    "src/auth/session.ts",
    // Review of AFT-595: an artifact folder's name alone never makes code an artifact.
    "src/auth/screenshots/capture.ts",
    "packages/server/src/auth/screenshots/capture.ts",
    "apps/web/src/billing/artifacts/invoice.ts",
    "src/security/test-results/parse.ts",
    "src/payments/.aftermath/hook.mjs",
    "e2e/artifacts/auth/setup.swift",
    // AFT-613: a report folder in a source root or a sensitive module holds source, not run output.
    "apps/web/src/billing/reports/invoice.html",
    "src/billing/reports/columns.json",
    "src/security/reports/allowlist.json",
    "src/auth/reports/email.html",
    "billing/reports/template.html",
  ])("%s is source: still strict", (path) => {
    expect(isArtifactPath(path)).toBe(false);
    expect(pathRisk([], path, 10).level).toBe("strict");
  });

  it("a change with a source file and a sensitive screenshot takes the source's level", () => {
    const r = changeRisk({
      policies: [],
      errors: [],
      paths: ["packages/server/src/kanban/engine.ts", "e2e/artifacts/billing-plan-selected.png"],
      changedLines: 20,
    });
    expect(r.level).toBe("normal");
  });

  it("a rule file stays strict, whatever folder it is in", () => {
    expect(strictFloorOf("artifacts/CLAUDE.md")).toBe("a rule file");
  });
});

describe("pathRisk with policies", () => {
  const root = policy(".aftermath-risk.json", {
    rules: [
      { paths: ["packages/server/src/db/**"], level: "strict", why: "migrations" },
      { paths: ["**/*.css"], level: "light", why: "style", maxLines: 20 },
      { paths: ["packages/server/src/db/notes.ts"], level: "normal" },
    ],
  });
  const nested = policy("apps/web/.aftermath-risk.json", {
    default: "light",
    strictNeedsOwner: true,
    rules: [{ paths: ["src/data/**"], level: "strict", why: "web data layer" }],
  });

  it("the last matching rule in a file wins", () => {
    expect(pathRisk([root], "packages/server/src/db/cards.ts", 1).level).toBe("strict");
    expect(pathRisk([root], "packages/server/src/db/notes.ts", 1)).toMatchObject({
      level: "normal",
      why: ".aftermath-risk.json: packages/server/src/db/notes.ts",
    });
  });

  it("maxLines matches only a small enough change", () => {
    expect(pathRisk([root], "apps/x/a.css", 20).level).toBe("light");
    expect(pathRisk([root], "apps/x/a.css", 21).level).toBe("normal");
    expect(pathRisk([root], "apps/x/a.css", null).level).toBe("normal");
  });

  it("a deeper policy file overrides a shallower one in its folder only", () => {
    expect(pathRisk([root, nested], "apps/web/src/data/board.ts", 1)).toMatchObject({
      level: "strict",
      why: "web data layer",
      ownerApproval: true,
    });
    // Its default covers its own tree, also over the root's rule.
    expect(pathRisk([nested, root], "apps/web/src/a.css", 999)).toMatchObject({ level: "light", why: "apps/web/.aftermath-risk.json: default" });
    // Outside its folder: the root's rules and the built-in default.
    expect(pathRisk([root, nested], "apps/webx/src/data/x.ts", 1).level).toBe("normal");
  });

  it("no policy lowers the always-strict floor", () => {
    const lax = policy(".aftermath-risk.json", { default: "light", rules: [{ paths: ["**"], level: "light" }] });
    expect(pathRisk([lax], "src/auth/x.ts", 1).level).toBe("strict");
    expect(pathRisk([lax], ".aftermath-risk.json", 1).level).toBe("strict");
    expect(pathRisk([lax], "src/a.ts", 1).level).toBe("light");
  });

  it("strictNeedsOwner from the nearest file that says it", () => {
    const off = policy("apps/web/src/.aftermath-risk.json", { strictNeedsOwner: false });
    expect(pathRisk([nested, off], "apps/web/src/data/x.ts", 1).ownerApproval).toBe(false);
    expect(pathRisk([nested], "apps/web/src/auth/x.ts", 1).ownerApproval).toBe(true);
    expect(pathRisk([nested], "apps/web/src/a.ts", 1).ownerApproval).toBe(false);
  });
});

describe("changeRisk", () => {
  it("the strictest path decides, with its reasons grouped", () => {
    const r = changeRisk({ policies: [], errors: [], paths: ["README.md", "src/a.test.ts", "docs/b.md"], changedLines: 5 });
    expect(r).toEqual({ level: "light", reasons: ["docs only (2 files)", "tests only: src/a.test.ts"], ownerApproval: false });
    const s = changeRisk({ policies: [], errors: [], paths: ["README.md", "src/a.ts", "src/auth/x.ts"], changedLines: 5 });
    expect(s.level).toBe("strict");
    expect(s.reasons).toEqual(["auth, credentials, billing, user data or security (auth): src/auth/x.ts"]);
  });

  it("an unreadable policy makes the change strict", () => {
    const r = changeRisk({ policies: [], errors: [{ path: ".aftermath-risk.json", error: "not valid JSON" }], paths: ["README.md"], changedLines: 1 });
    expect(r).toEqual({ level: "strict", reasons: [".aftermath-risk.json could not be read: not valid JSON"], ownerApproval: false });
  });

  it("no change read, or none, is normal", () => {
    expect(changeRisk({ policies: [], errors: [], paths: null, changedLines: null }).level).toBe("normal");
    expect(changeRisk({ policies: [], errors: [], paths: [], changedLines: 0 }).level).toBe("normal");
  });

  it("caps the reasons", () => {
    const pol = policy(".aftermath-risk.json", {
      rules: ["a", "b", "c", "d", "e", "f", "g"].map((x) => ({ paths: [`${x}/**`], level: "normal", why: x })),
    });
    const r = changeRisk({ policies: [pol], errors: [], paths: ["a/1", "b/1", "c/1", "d/1", "e/1", "f/1", "g/1"], changedLines: 7 });
    expect(r.reasons).toHaveLength(5);
  });
});

describe("cardRiskOf", () => {
  const light = { level: "light" as const, reasons: ["docs only: README.md"], ownerApproval: false };
  it("is absent with nothing read and nothing raised", () => {
    expect(cardRiskOf(null, null)).toBeNull();
    expect(effectiveRisk(null)).toBe("normal");
  });
  it("the owner's raise goes on top, never lower", () => {
    expect(cardRiskOf(light, "strict")?.level).toBe("strict");
    expect(cardRiskOf({ ...light, level: "strict" }, "light")?.level).toBe("strict");
    expect(cardRiskOf(null, "strict")).toEqual({ level: "strict", computed: null, reasons: [], raised: "strict", ownerApproval: false });
    expect(cardRiskOf(null, "light")?.level).toBe("normal");
  });
  it("says why on the card's activity", () => {
    expect(riskLine(cardRiskOf(light, null)!)).toBe("Risk: light — docs only: README.md");
    expect(riskLine(cardRiskOf(light, "normal")!)).toBe("Risk: normal — docs only: README.md (raised by the owner)");
  });
});

describe("Aftermath's own policy", () => {
  const text = readFileSync(join(import.meta.dirname, "../../../../.aftermath-risk.json"), "utf8");
  const parsed = parseRiskPolicy(".aftermath-risk.json", text);
  if ("error" in parsed) throw new Error(parsed.error);
  const level = (path: string, lines = 10) => pathRisk([parsed], path, lines).level;

  it.each([
    "packages/server/src/auth/session.ts",
    "infra/auth-worker/src/index.ts",
    "packages/server/src/sandbox/policy.ts",
    "packages/server/src/kanban/agent-env-allow.ts",
    "packages/contracts/src/allowed-hosts.ts",
    "packages/server/src/db/migrations.ts",
    "packages/server/src/db/card-metrics.ts",
    "packages/server/src/kanban/engine.ts",
    "packages/server/src/kanban/merge-queue.ts",
    "packages/server/src/kanban/risk-policy.ts",
    "packages/server/src/kanban/engine-moves.test.ts",
    "scripts/board-e2e/run.mjs",
    "e2e/fixtures/app.ts",
    "packages/server/src/test-support/tools.ts",
    "scripts/package.mjs",
    "apps/desktop/electron-builder.json",
    "apps/desktop/electron-builder.config.mjs",
    "package.json",
  ])("%s is strict", (path) => {
    expect(level(path)).toBe("strict");
  });

  it.each([
    ["README.md", 500],
    ["docs/notes/x.md", 500],
    ["packages/server/src/chat/x.test.ts", 500],
    ["e2e/chat-paths.spec.ts", 500],
    ["apps/web/src/board/card-view.ts", 30],
    ["apps/web/src/styles/app.css", 30],
  ])("%s is light", (path, lines) => {
    expect(level(path, lines)).toBe("light");
  });

  it.each([
    ["apps/web/src/board/card-view.ts", 200],
    ["packages/server/src/chat/service.ts", 5],
  ])("%s is normal", (path, lines) => {
    expect(level(path, lines)).toBe("normal");
  });
});

describe("stored risk and the review prompt", () => {
  it("parses a stored level leniently", () => {
    expect(parseStoredRisk(null)).toBeNull();
    expect(parseStoredRisk("{bad")).toBeNull();
    expect(parseStoredRisk(JSON.stringify({ level: "x" }))).toBeNull();
    expect(parseStoredRisk(JSON.stringify({ level: "strict", reasons: ["a", 3], ownerApproval: true }))).toEqual({
      level: "strict",
      reasons: ["a"],
      ownerApproval: true,
    });
    expect(cardRiskOfRow({ risk: JSON.stringify({ level: "light", reasons: [] }), riskRaised: "normal" })?.level).toBe("normal");
  });

  it("changeRiskFrom fails closed when git could not read", () => {
    expect(changeRiskFrom(null, ["README.md"]).level).toBe("strict");
    expect(changeRiskFrom({ policies: [], changedLines: 1 }, null).level).toBe("strict");
    expect(changeRiskFrom({ policies: [{ path: ".aftermath-risk.json", text: null }], changedLines: 1 }, ["README.md"]).level).toBe("strict");
    expect(changeRiskFrom({ policies: [], changedLines: 1 }, ["README.md"]).level).toBe("light");
  });

  it("tells the reviewer what a light or strict level asks", () => {
    const base = { computed: null, raised: null, ownerApproval: false };
    expect(reviewRiskSection(null)).toBeNull();
    expect(reviewRiskSection({ ...base, level: "normal", reasons: [] })).toBeNull();
    expect(reviewRiskSection({ ...base, level: "light", reasons: ["docs only: README.md"] })).toMatch(
      /^Risk level: light \(docs only: README\.md\)\. .*no Test \(e2e\) step.*blocker and major findings only/,
    );
    expect(reviewRiskSection({ ...base, level: "strict", reasons: [], ownerApproval: true })).toMatch(/thoroughly.*The owner approves it before it merges\.$/);
    const prompt = reviewPrompt({ title: "T", description: "D" }, "abc", null, false, { ...base, level: "light", reasons: [] });
    expect(prompt).toContain("Risk level: light.");
    expect(reviewPrompt({ title: "T", description: "D" }, "abc")).not.toContain("Risk level");
  });
});

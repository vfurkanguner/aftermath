import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { choreRisk } from "./card-fields.js";
import { changeRiskFrom } from "./risk-policy.js";

/**
 * Flaky on main (2026-12-13): `phase-13-review-converge.spec.ts › converge-carried-anchored-unchanged-skip`
 * timed out waiting for "Follow-ups: pipe-anchor one" on many unrelated branches. No race: since the
 * board risk policy (651d4a76) a change of tests alone is a light card, and a light card's approve
 * opens no follow-up card (`approveFindingsWrite`, `light`). `pipe-anchor` wrote nothing and the
 * owner's restart (`Continue.json`) writes `tests/card.e2e.ts` only, so the anchored re-review's
 * approve recorded the carried minor and the card never came. Branches that had not taken main's
 * fixture fix kept failing the same way.
 *
 * These read the scripted agent's fixtures the converge specs play and judge the change they leave
 * behind with the server's own policy (the e2e repo has no `.aftermath-risk.json`; the card has no
 * type), so a fixture edit that makes a follow-up scenario light fails here, not after 6 minutes.
 */
const FIXTURES = join(import.meta.dirname, "../../../../e2e/fixtures/agent/phase-13-pipeline");

type Apply = { readonly op: string; readonly path?: string; readonly text?: string };
type Step = { readonly type: string; readonly apply?: ReadonlyArray<Apply> };

/** The paths a fixture's steps write (its `apply` ops), and how many lines they add. */
const writesOf = (name: string): { paths: string[]; lines: number } => {
  const fixture = JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8")) as { steps: ReadonlyArray<Step> };
  const paths: string[] = [];
  let lines = 0;
  for (const step of fixture.steps) {
    for (const op of step.apply ?? []) {
      if (op.path === undefined) continue;
      paths.push(op.path);
      lines += (op.text ?? "").split("\n").filter((l) => l !== "").length;
    }
  }
  return { paths, lines };
};

/** The level the review reads (`readCardRisk`) for the change the given runs left behind. */
const levelAfter = (...runs: string[]) => {
  const writes = runs.map(writesOf);
  const paths = [...new Set(writes.flatMap((w) => w.paths))].sort();
  const changedLines = writes.reduce((n, w) => n + w.lines, 0);
  return { paths, level: choreRisk(changeRiskFrom({ policies: [], changedLines }, paths), null).level };
};

describe("phase-13 converge fixtures: an approve that opens a follow-up card is never light", () => {
  it("converge-carried-anchored-unchanged-skip: pipe-anchor's run plus the owner's restart (Continue)", () => {
    const { paths, level } = levelAfter("pipe-anchor", "Continue");
    expect(level).not.toBe("light");
    // The restart's own change is tests alone: the card's run must have changed product code.
    expect(paths).toContain("tests/card.e2e.ts");
    expect(paths.some((p) => !p.startsWith("tests/"))).toBe(true);
  });

  it("converge-minor-only-approves-with-follow-up: pipe-minor's run", () => {
    expect(levelAfter("pipe-minor").level).not.toBe("light");
  });

  it("the restart alone (tests only) is light, which is why the card's run must write a source file", () => {
    expect(levelAfter("Continue").level).toBe("light");
  });
});

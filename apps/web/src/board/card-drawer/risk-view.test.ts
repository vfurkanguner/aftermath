import { describe, expect, test } from "vite-plus/test";
import { raiseOptions, RISK_COPY, riskChipText } from "./risk-view";

describe("risk policy in the card drawer", () => {
  test("the owner raises only above the policy's level", () => {
    expect(raiseOptions("light")).toEqual(["normal", "strict"]);
    expect(raiseOptions("normal")).toEqual(["strict"]);
    expect(raiseOptions("strict")).toEqual([]);
    // Not read yet: anything stricter than light.
    expect(raiseOptions(null)).toEqual(["normal", "strict"]);
  });

  test("each level says what path it takes", () => {
    expect(RISK_COPY.path.light).toMatch(/no Test \(e2e\) step/);
    expect(RISK_COPY.policy(null)).toBe("Policy's level");
    expect(RISK_COPY.policy("light")).toBe("Policy's level (Light)");
    expect(riskChipText("strict")).toBe("Strict change");
  });
});

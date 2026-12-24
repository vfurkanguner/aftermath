import { expect, test } from "vite-plus/test";
import { planSteps } from "./plan-steps";

test("a numbered plan reads as steps, title and detail", () => {
  expect(planSteps("# Plan\n\n1. **Make a place to keep sign-ins**: remembers who is signed in\n2. Send the `email` link\n   - works once\n   - expires after 15 minutes\n")).toEqual([
    { title: "Make a place to keep sign-ins", detail: "remembers who is signed in" },
    { title: "Send the email link", detail: "works once · expires after 15 minutes" },
  ]);
});

test("anything a row cannot say in full stays markdown", () => {
  for (const plan of ["Just words", "1. One", "Intro words.\n1. A\n2. B", "1. A\n2. B\n\nRisks: many", "1. A\n   ```sh\n   rm x\n   ```\n2. B", `1. A\n2. ${"b".repeat(300)}`, "1. A\n3. C"]) {
    expect(planSteps(plan), plan).toBeNull();
  }
});

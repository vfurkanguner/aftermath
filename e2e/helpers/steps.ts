import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Opens what a turn folds away: a finished turn's work ("Worked for 12s"), a running turn's earlier
 * steps, and each step that stands for several calls ("Read 4 files"). Closed content is not in the
 * page, so a spec that reads a tool row, a decision or a thought opens it first, on purpose.
 */
export async function openSteps(scope: Page | Locator): Promise<void> {
  for (const id of ["turn-steps-toggle", "turn-steps-so-far", "turn-steps-earlier", "turn-tasks-done-toggle", "turn-tasks-more", "turn-task-toggle"]) await openAll(scope.getByTestId(id));
  for (const id of ["command-group", "step-batch"]) await openAll(scope.getByTestId(id).locator(":scope > button"));
}

async function openAll(toggles: Locator): Promise<void> {
  // One at a time: opening one can bring others in (a later turn's stay where they are).
  for (let i = 0; i < (await toggles.count()); i += 1) {
    const toggle = toggles.nth(i);
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  }
}

/** Waits for the turn to end, then opens what it folded away. */
export async function openEndedSteps(scope: Page | Locator): Promise<void> {
  await expect(scope.getByTestId("turn-running")).toHaveCount(0, { timeout: 30_000 });
  await openSteps(scope);
}

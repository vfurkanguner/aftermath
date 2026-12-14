import { MAIN_E2E_TASK_PROMPT, MAIN_E2E_TASK_SCHEDULE, MAIN_E2E_TASK_TITLE, parseSchedule } from "@aftermath/contracts";
import { Effect } from "effect";
import * as Cards from "../db/cards.js";
import type { CardRow } from "../db/cards.js";
import { readTestSettings } from "../kanban/e2e-config.js";
import { firstSlotAfter } from "./due.js";
import * as Store from "./store.js";

/*
 * Harness 2026-12-14 (card "main's test baseline is empty"): the nightly (`main-e2e`) was the
 * owner's to add, and none was: no nightly and no main batch (it runs as that task's run) ever ran,
 * so main's baseline (`main_test_results`) got no whole-suite row. The project's "Nightly e2e on
 * main" task is now seeded once (every day at 03:00, on), for each project with cards whose suite
 * may run outside the sandbox (the nightly refuses to run otherwise). Never again after the owner
 * deleted it. It runs no agent turn: its agent and model are only the form's (a card's).
 */

/** The project's nightly task, seeded once. Returns the new task's id, or null. */
export const seedMainE2eTask = (
  card: Pick<CardRow, "projectId" | "agent" | "model" | "permissionMode">,
  nowMs: number,
  timezone: string,
) =>
  Effect.gen(function* () {
    const parsed = parseSchedule(MAIN_E2E_TASK_SCHEDULE);
    if (!parsed.ok) return null;
    const slot = { trigger: "cron" as const, cron: parsed.cron, runAt: null, timezone };
    return yield* Store.seedActionTask(
      {
        projectId: card.projectId,
        title: MAIN_E2E_TASK_TITLE,
        prompt: MAIN_E2E_TASK_PROMPT,
        ...slot,
        scheduleText: MAIN_E2E_TASK_SCHEDULE,
        // An action task's target is fixed; a red main makes its own card.
        target: "card",
        cardColumn: "todo",
        action: "main-e2e",
        agent: card.agent,
        model: card.model,
        accountId: null,
        permissionMode: card.permissionMode,
        maxTurns: null,
        dailyCap: 1,
        enabled: true,
        nextRunAt: firstSlotAfter(slot, nowMs),
      },
      nowMs,
    );
  });

/**
 * Every project with a card (a goal does not count) whose suite may run outside the sandbox gets
 * its nightly task, once. Returns the projects seeded.
 */
export const seedMainE2eTasks = (nowMs: number, timezone: string) =>
  Effect.gen(function* () {
    const seeded: string[] = [];
    for (const projectId of yield* Cards.projectIdsWithCards()) {
      if (yield* Store.wasSeeded(projectId, "main-e2e")) continue;
      if (!(yield* readTestSettings(projectId)).suiteUnsandboxed) continue;
      const cards = yield* Cards.listByProject(projectId);
      const card = cards.find((c) => c.kind !== "goal");
      if (card === undefined) continue;
      if ((yield* seedMainE2eTask(card, nowMs, timezone)) !== null) seeded.push(projectId);
    }
    return seeded;
  });

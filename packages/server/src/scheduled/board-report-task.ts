import {
  BOARD_REPORT_TASK_PROMPT,
  BOARD_REPORT_TASK_SCHEDULE,
  BOARD_REPORT_TASK_TITLE,
  parseSchedule,
} from "@aftermath/contracts";
import { Effect } from "effect";
import * as Cards from "../db/cards.js";
import type { CardRow } from "../db/cards.js";
import { firstSlotAfter } from "./due.js";
import * as Store from "./store.js";

/*
 * Metrics 2 (roadmap C4): the project's "Daily board report" task (every day at 09:00 local, on),
 * seeded once per project with cards; never again after the owner deleted it. It runs no agent
 * turn: its agent and model are only the form's (a card's of the project).
 */

/** The project's report task, seeded once. Returns the new task's id, or null. */
export const seedBoardReportTask = (
  card: Pick<CardRow, "projectId" | "agent" | "model" | "permissionMode">,
  nowMs: number,
  timezone: string,
) =>
  Effect.gen(function* () {
    const parsed = parseSchedule(BOARD_REPORT_TASK_SCHEDULE);
    if (!parsed.ok) return null;
    const slot = { trigger: "cron" as const, cron: parsed.cron, runAt: null, timezone };
    return yield* Store.seedActionTask(
      {
        projectId: card.projectId,
        title: BOARD_REPORT_TASK_TITLE,
        prompt: BOARD_REPORT_TASK_PROMPT,
        ...slot,
        scheduleText: BOARD_REPORT_TASK_SCHEDULE,
        // An action task's target is fixed (as the follow-ups batch's); it makes no card.
        target: "card",
        cardColumn: "todo",
        action: "board-report",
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

/** Every project with a card (a goal does not count) gets its report task, once. Returns the projects seeded. */
export const seedBoardReportTasks = (nowMs: number, timezone: string) =>
  Effect.gen(function* () {
    const seeded: string[] = [];
    for (const projectId of yield* Cards.projectIdsWithCards()) {
      if (yield* Store.wasSeeded(projectId, "board-report")) continue;
      const cards = yield* Cards.listByProject(projectId);
      const card = cards.find((c) => c.kind !== "goal");
      if (card === undefined) continue;
      if ((yield* seedBoardReportTask(card, nowMs, timezone)) !== null) seeded.push(projectId);
    }
    return seeded;
  });

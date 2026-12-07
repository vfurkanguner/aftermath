import { randomUUID } from "node:crypto";
import { BOARD_CARDS_MAX, CARD_DESCRIPTION_MAX_BYTES, type ReviewFinding } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import type { CardRow } from "../db/cards.js";
import { FOLLOW_UPS_OPENED_LINE, followUpsLine, followUpsTitle } from "./pipeline.js";
import { followUpsSection } from "./prompt.js";
import { rankAt } from "./ranks.js";

/** Between two approves' sections of one follow-up card. */
const SECTION_SEPARATOR = "\n\n---\n\n";

const fits = (description: string): boolean => Buffer.byteLength(description, "utf8") <= CARD_DESCRIPTION_MAX_BYTES;

/**
 * Review convergence: the database side of an approve that left minor and nit findings open
 * (inside the review's end transaction). The card's one "Follow-ups: <title>" card gets them: a
 * new Backlog card that depends on the card (it waits until the card is done), or, while the one
 * opened earlier still waits in Backlog or Todo, a new section of its description. Nothing is
 * written past the board's card limit or the description's size limit. The card's activity says
 * so. Returns the follow-up card's id, or null when nothing was written.
 */
export const followUpsWrite = (card: CardRow, findings: ReadonlyArray<ReviewFinding>) =>
  Effect.gen(function* () {
    if (findings.length === 0) return null;
    const title = followUpsTitle(card.title);
    const section = followUpsSection(card, findings);
    const existing = yield* Cards.openByTitle(card.projectId, title);
    let id: string | null = null;
    if (Option.isSome(existing) && (existing.value.column === "backlog" || existing.value.column === "todo")) {
      const description = `${existing.value.description}${SECTION_SEPARATOR}${section}`;
      if (fits(description)) {
        yield* Cards.update(existing.value.id, { description });
        id = existing.value.id;
      }
    } else if ((yield* Cards.countByProject(card.projectId)) < BOARD_CARDS_MAX && fits(section)) {
      const ranks = yield* Cards.neighbours(card.projectId, "backlog");
      const opened = yield* Cards.insert({
        id: randomUUID(),
        projectId: card.projectId,
        column: "backlog",
        rank: rankAt(ranks, ranks.length),
        title,
        description: section,
        agent: card.agent,
        model: card.model,
        permissionMode: card.permissionMode,
        accountId: card.accountId,
      }).pipe(Effect.option);
      if (Option.isSome(opened)) {
        id = opened.value.id;
        // Linked to the card: it waits on it (a new card, so no loop and the same project).
        yield* Cards.setDependsOn(id, [card.id]);
        yield* CardActivity.add(id, FOLLOW_UPS_OPENED_LINE);
      }
    }
    if (id !== null) yield* CardActivity.add(card.id, followUpsLine(findings.length));
    return id;
  });

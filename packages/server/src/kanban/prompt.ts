import { CONTINUE_PROMPT } from "@aftermath/contracts";
import type { CardRunRow } from "../db/card-runs.js";
import type { CardRow } from "../db/cards.js";

/*
 * The text a card run sends. A first run sends the card itself; every later run on the same
 * thread sends `CONTINUE_PROMPT`, plus the authoritative new title and description (never a
 * textual diff) when the card was edited since the last run that actually started. The card's
 * unsent images go along with either (the caller passes their ids).
 */

const EDITED_NOTICE = "\n\nThe card was edited since the last run.";
const TITLE_LABEL = "\nTitle: ";
const DESCRIPTION_LABEL = "\n\nDescription:\n";
const TITLE_DESCRIPTION_SEPARATOR = "\n\n";

/** `title + "\n\n" + description`; the description is omitted when empty. */
export const firstPrompt = (card: Pick<CardRow, "title" | "description">): string =>
  card.description === "" ? card.title : `${card.title}${TITLE_DESCRIPTION_SEPARATOR}${card.description}`;

/**
 * `CONTINUE_PROMPT`, then, when the card's `contentRev` moved since `lastStartedRun`, the edit
 * notice with the title (when it differs from the run's snapshot) and the full description
 * (when it differs).
 */
export const continuePrompt = (
  card: Pick<CardRow, "title" | "description" | "contentRev">,
  lastStartedRun: Pick<CardRunRow, "contentRev" | "titleSnapshot" | "descriptionSnapshot">,
): string => {
  if (card.contentRev === lastStartedRun.contentRev) return CONTINUE_PROMPT;
  let text = `${CONTINUE_PROMPT}${EDITED_NOTICE}`;
  if (card.title !== lastStartedRun.titleSnapshot) text += `${TITLE_LABEL}${card.title}`;
  if (card.description !== lastStartedRun.descriptionSnapshot) {
    text += `${DESCRIPTION_LABEL}${card.description}`;
  }
  return text;
};

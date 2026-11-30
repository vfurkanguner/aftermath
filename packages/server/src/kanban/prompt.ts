import { CONTINUE_PROMPT, TESTS_FAILED_COPY, type TestReport } from "@aftermath/contracts";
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

const TEST_INSTRUCTIONS = [
  "This card is in Test (e2e). Add or update end-to-end tests that cover this card's change, using the project's e2e setup (e2e.config.ts and its test files).",
  "The e2e MCP server is attached to this turn: open a session to drive the app and record the steps and locator assertions you then write into a test file.",
  "Prefer locator assertions over agent steps. Do not run the suite yourself: Aftermath runs it after this turn, and its result decides whether the card is done.",
].join("\n");
const FAILURE_INTRO = "The e2e suite failed on this card.";
const FAILURE_OUTRO = "Fix the code (or a test that is wrong) so the suite passes.";
const REPORT_LABEL = "Report: ";

/**
 * A test run's agent turn: the card itself (so a card never told its task still gets it), then
 * what to do. Starts with the card's title.
 */
export const testPrompt = (card: Pick<CardRow, "title" | "description">): string =>
  `${firstPrompt(card)}${TITLE_DESCRIPTION_SEPARATOR}${TEST_INSTRUCTIONS}`;

/** Resume of a `tests-failed` card: the report of the suite run that failed. */
export const testFailurePrompt = (report: TestReport): string => {
  const lines = [
    `${TESTS_FAILED_COPY}: ${report.failed} failed, ${report.passed} passed. ${FAILURE_INTRO}`,
    "",
    ...report.failures.map((f) => `- ${f.name}\n  ${f.message.replaceAll("\n", "\n  ")}${f.screenshot === undefined ? "" : `\n  Screenshot: ${f.screenshot}`}`),
    ...(report.failuresOmitted === undefined ? [] : [`- and ${report.failuresOmitted} more failing tests (see the report)`]),
    ...(report.reportPath === undefined ? [] : ["", `${REPORT_LABEL}${report.reportPath}`]),
    "",
    FAILURE_OUTRO,
  ];
  return lines.join("\n");
};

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

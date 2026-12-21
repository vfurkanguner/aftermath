/*
 * Runner runs (AFT-630): how a card turn's failure says the runner machine itself was the trouble
 * (lost, refused the run, or its work could not come back), so the board makes it the harness's
 * error rather than the card's. A turn that ran on the runner and failed there carries no prefix.
 */

export const RUNNER_TROUBLE_PREFIX = "Runner machine: ";
/** The harness failure's `where` (its "Harness: …" card groups repeats under it). */
export const RUNNER_HARNESS_WHERE = "Runner machine";

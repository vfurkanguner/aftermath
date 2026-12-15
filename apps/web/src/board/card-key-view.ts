import { isProjectKey, PROJECT_KEY_MAX } from "@aftermath/contracts";

/*
 * Card keys (2026-12-15): the board settings' "Card key" field. The key is typed in upper case
 * ("aft" shows as AFT), checked here before it is sent, and refused by the host when another
 * project holds it. The cards keep their numbers: AFT-12 becomes NEW-12.
 */

export const CARD_KEY_COPY = {
  title: "Card key",
  intro: "The prefix of this project's card keys, as in AFT-12. Changing it keeps each card's number: AFT-12 becomes NEW-12. Branches already made keep their names.",
  label: "Card key",
  invalid: "Use 2–10 letters or digits, starting with a letter",
  taken: "Another project uses this key",
  saved: "Saved.",
  save: "Save",
  cancel: "Cancel",
} as const;

/** What the field holds as typed: upper case, no spaces, at most `PROJECT_KEY_MAX` characters. */
export const normalizeCardKeyInput = (text: string): string =>
  text.toUpperCase().replace(/\s+/g, "").slice(0, PROJECT_KEY_MAX);

/** The field's problem before saving, else null. */
export const cardKeyIssue = (key: string): string | null => (isProjectKey(key) ? null : CARD_KEY_COPY.invalid);

/** `SetProjectKey`'s refusal in words; undefined for any other error. */
export const cardKeyRefusalCopy = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null || !("_tag" in error) || error._tag !== "ProjectKeyRefused") return undefined;
  return "reason" in error && error.reason === "taken" ? CARD_KEY_COPY.taken : CARD_KEY_COPY.invalid;
};

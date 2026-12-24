import type { AccountInvalidReason } from "@aftermath/contracts";

/** Fixed copy per `AccountInvalid` reason (never the server's text); one entry per contract reason. */
const ACCOUNT_INVALID_COPY: Readonly<Record<AccountInvalidReason, string>> = {
  name: "That account name is not valid.",
  limit: "The account limit is reached.",
  "config-dir": "That account folder cannot be used.",
  kind: "That account is for another agent.",
  removed: "That account was removed.",
  "in-use": "Locked: the card's thread has started.",
  "api-key": "That API key could not be stored.",
};
const ACCOUNT_NOT_FOUND_COPY = "That account no longer exists.";

/** The copy for an account failure of a card or thread call; `null` when `error` is not one. */
export const accountErrorCopy = (error: unknown): string | null => {
  if (typeof error !== "object" || error === null || !("_tag" in error)) return null;
  if (error._tag === "AccountNotFound") return ACCOUNT_NOT_FOUND_COPY;
  if (error._tag !== "AccountInvalid") return null;
  const reason = "reason" in error ? (error.reason as AccountInvalidReason) : undefined;
  return (reason !== undefined ? ACCOUNT_INVALID_COPY[reason] : undefined) ?? "That account cannot be used.";
};

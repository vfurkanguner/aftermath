/**
 * Device final wave (review M4): the copy for an action only the owner may take, refused for a
 * person (a paired non-owner) by the host. Fixed text, never the server's.
 */
export const OWNER_ONLY_COPY = "Only the owner can do that.";
export const APPROVAL_OWNER_ONLY_COPY = "Only the owner can answer this request.";

/** The copy for `OwnerOnlySetting` or `ApprovalOwnerOnly`; `null` when `error` is neither. */
export const ownerOnlyCopy = (error: unknown): string | null => {
  if (typeof error !== "object" || error === null || !("_tag" in error)) return null;
  if (error._tag === "ApprovalOwnerOnly") return APPROVAL_OWNER_ONLY_COPY;
  if (error._tag === "OwnerOnlySetting") return OWNER_ONLY_COPY;
  return null;
};

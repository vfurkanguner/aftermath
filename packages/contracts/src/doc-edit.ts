/* What the whiteboard's and the spreadsheet's edits share. */

/** An edit that does not fit what is there; its message is for the agent that made it. */
export class EditRefused extends Error {}

/** Two decimals are enough for a place on a board. */
export const round = (n: number): number => Math.round(n * 100) / 100;

/** A readable id of its own: `payment`, `payment-2`. */
export const freshId = (from: string, taken: ReadonlySet<string>): string => {
  const base =
    from
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32)
      .replace(/-+$/, "") || "item";
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
};

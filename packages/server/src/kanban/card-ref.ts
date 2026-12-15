/**
 * Card keys: how a harness text names another card, "AFT-12, <uuid>" (the key people say, the id
 * the tools also take); the uuid alone for a card read without a key or numbered before 0081.
 */
export interface CardRefFields {
  readonly id: string;
  readonly key?: string;
  readonly number?: number;
}
export const cardRefText = (c: CardRefFields): string =>
  c.key !== undefined && c.key !== "" && (c.number === undefined || c.number > 0) ? `${c.key}, ${c.id}` : c.id;

import { cardKeyOf, parseCardKey } from "@aftermath/contracts";

/*
 * Card keys (2026-12-15): a Spotlight query that is a card key ("AFT-123", any case) offers that
 * card. The project comes from its key, which the workspace already holds; the board finds the
 * card by its key once it loads (`requestCardDrawerByKey`), so the Spotlight never pulls the
 * lazily loaded board store.
 */

export interface CardKeyTarget {
  readonly projectId: string;
  readonly projectName: string;
  /** The key in its canonical form: "AFT-123". */
  readonly key: string;
}

interface KeyedProject {
  readonly id: string;
  readonly name: string;
  readonly cardKey?: string | undefined;
}

/** The card `query` names by its key, or null when it is no key or no project has that key. */
export const cardKeyTarget = (query: string, projects: ReadonlyArray<KeyedProject>): CardKeyTarget | null => {
  const parsed = parseCardKey(query);
  if (parsed === null) return null;
  const project = projects.find((p) => p.cardKey !== undefined && p.cardKey.toUpperCase() === parsed.projectKey);
  if (project === undefined) return null;
  return { projectId: project.id, projectName: project.name, key: cardKeyOf(parsed.projectKey, parsed.number) };
};

import { placeName } from "@aftermath/contracts";

/* What a pull request or issue lives on, in words, from its page's address (pure). */

/** "GitHub", "GitLab"; "the server" where the address does not tell. */
export const placeOf = (url: string): string => placeName(url) ?? "the server";
export const openOn = (url: string): string => {
  const name = placeName(url);
  return name === null ? "Open in the browser" : `Open on ${name}`;
};

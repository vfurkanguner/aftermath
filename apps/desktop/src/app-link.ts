/*
 * `aftermath://` links (macOS `open-url`). Anyone can make a page open one, so a link is never an
 * instruction: the only one acted on is `aftermath://signed-in` (the auth Worker's /done page opens
 * it after a sign-in), and all it does is bring the window to the front. It carries nothing; any
 * other path, a query, a fragment, a user or a port is ignored.
 */

export const FOCUS_LINK = "aftermath://signed-in";

/** What a link asks: `focus` for the one link above, `ignore` for everything else. */
export const appLinkAction = (raw: string): "focus" | "ignore" => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "ignore";
  }
  const plain = url.protocol === "aftermath:" && url.hostname === "signed-in" && (url.pathname === "" || url.pathname === "/");
  const bare = url.username === "" && url.password === "" && url.port === "" && url.search === "" && url.hash === "";
  return plain && bare ? "focus" : "ignore";
};

/** Electron's `app`, as far as links go. */
export interface LinkSource {
  on(event: "open-url", listener: (event: { preventDefault(): void }, url: string) => void): unknown;
}

/** Listens for `aftermath://` links; `focus` runs for the one link above and for nothing else. */
export const installAppLinks = (source: LinkSource, focus: () => void): void => {
  source.on("open-url", (event, url) => {
    event.preventDefault();
    if (appLinkAction(url) === "focus") focus();
  });
};

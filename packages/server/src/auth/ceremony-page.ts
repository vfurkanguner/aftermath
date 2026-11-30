/*
 * The ceremony pages the system browser shows (`/auth/*`): plain server-rendered HTML, no app
 * bundle, no script. The result line carries `data-testid="auth-result"`. Names are escaped; no page
 * ever shows a token or an attempt id.
 */

export const PAGE_COPY = {
  signedIn: "You're signed in to Aftermath",
  signedInNote: "You can close this tab and go back to Aftermath.",
  refused: "This Mac belongs to another account",
  refusedNote: "Only the account that first signed in on this Mac can sign in here.",
  didntFinish: "This sign-in didn't finish",
  didntFinishNote: "Close this tab and start again from Aftermath's Settings.",
  unavailable: "This sign-in method isn't available yet",
} as const;

export const HTTP_OK = 200;
export const HTTP_FOUND = 302;
export const HTTP_GONE = 410;
export const HTTP_NOT_FOUND = 404;
export const HTTP_METHOD_NOT_ALLOWED = 405;

/** Every ceremony response: never cached, never sends a Referer (the begin URL names the attempt). */
export const CEREMONY_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
};

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);

export const ceremonyPage = (result: string, note: string, detail?: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
  `<title>Aftermath sign-in</title><style>` +
  `body{font:15px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#f6f6f4;color:#1c1c1a}` +
  `main{max-width:28rem;padding:2rem}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:.25rem 0;color:#55554f}` +
  `@media (prefers-color-scheme:dark){body{background:#181816;color:#ecece8}p{color:#a5a59e}}` +
  `</style></head><body><main><h1 data-testid="auth-result">${escapeHtml(result)}</h1>` +
  (detail === undefined ? "" : `<p data-testid="auth-detail">${escapeHtml(detail)}</p>`) +
  `<p>${escapeHtml(note)}</p></main></body></html>`;

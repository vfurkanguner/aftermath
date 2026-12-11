/*
 * The ceremony pages the system browser shows (`/auth/*`): plain server-rendered HTML, no app
 * bundle. The result pages carry no script; the passkey page (Task 3) loads one script from this
 * origin (`/auth/assets/ceremony.js`) and has no inline script. The result line carries
 * `data-testid="auth-result"`. Names are escaped; no page ever shows a token or an attempt id.
 */

export const PAGE_COPY = {
  signedIn: "You're signed in to Aftermath",
  signedInNote: "You can close this tab and go back to Aftermath.",
  refused: "This Mac belongs to another account",
  refusedNote: "Only the account that first signed in on this Mac can sign in here.",
  didntFinish: "This sign-in didn't finish",
  didntFinishNote: "Close this tab and start again from Aftermath's Settings.",
  unavailable: "This sign-in method isn't available yet",
  passkeyAdded: "Passkey added",
  passkeyAddedNote: "You can sign in with it from Aftermath's Settings. You can close this tab.",
  googleLinked: "Google linked",
  googleLinkedNote: "You can now also sign in with Google. You can close this tab.",
  pairVerified: "Google confirmed your account",
  pairVerifiedNote: "You can close this tab and go back to Aftermath to finish pairing.",
  // Amendment 2026-12-10: Apple, magic links, "Allow sign-up".
  appleLinked: "Apple linked",
  appleLinkedNote: "You can now also sign in with Apple. You can close this tab.",
  refusedLinkNote: "This Apple ID isn't linked to this Mac's account. Sign in another way, then link Apple in Aftermath's Settings.",
  signUpOff: "Sign-up is off on this Mac",
  signUpOffNote: "Turn on \u201cAllow sign-up\u201d in Aftermath's Settings \u2192 Sign-in, or sign up with a passkey.",
  checkInbox: "Check your inbox",
  checkInboxNote: (to: string, minutes: number, privateRelay = false): string =>
    `We sent a sign-in link to ${to}. Open it on this Mac, in this browser. It works once and expires in ${minutes} minutes.` +
    (privateRelay ? " This is an Apple Hide My Email address: Apple's relay forwards the mail only if the sender is registered with Apple." : ""),
  linkNotSent: "The sign-in link couldn't be sent",
  tooManyLinks: "Too many links to this address",
  tooManyLinksNote: (minutes: number): string => `Try again in ${minutes} min.`,
  linkInvalid: "This link was used or has expired",
  linkInvalidNote:
    "A link works once, before it expires, and only in the browser where you started signing in on this Mac. Start again from Aftermath's Settings to get a new one.",
  emailVerified: "Email verified",
  emailVerifiedNote: "You can now sign in with an email link. You can close this tab.",
} as const;

/** The passkey page (`/auth/begin` for a passkey attempt), per mode. */
export const PASSKEY_COPY = {
  register: {
    title: "Create your Aftermath account",
    note: "This Mac has no account yet. Your name and email are shown to the Macs you pair with; they are not verified.",
    button: "Create a passkey",
  },
  add: { title: "Add a passkey", note: "The passkey is added to the account signed in on this Mac.", button: "Add a passkey" },
  authenticate: { title: "Sign in to Aftermath", note: "Use the passkey you made for this Mac.", button: "Sign in with a passkey" },
  name: "Your name",
  email: "Email",
  working: "Waiting for your passkey…",
} as const;

export type PasskeyMode = "register" | "add" | "authenticate";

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

/** The passkey page: its own script from this origin, fetches to this origin, nothing else. */
export const PASSKEY_PAGE_CSP =
  "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

/** The ceremony script's answer headers (served from memory, never cached). */
export const SCRIPT_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/javascript; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "same-origin",
};

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);

const HEAD =
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
  `<title>Aftermath sign-in</title><style>` +
  `body{font:15px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#f6f6f4;color:#1c1c1a}` +
  `main{max-width:28rem;padding:2rem}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:.25rem 0;color:#55554f}` +
  `form,.actions{display:flex;flex-direction:column;gap:.5rem;margin-top:1rem}label{display:flex;flex-direction:column;gap:.25rem;font-size:.85rem;color:#55554f}` +
  `input{font:inherit;padding:.4rem .5rem;border:1px solid #c9c9c2;border-radius:6px;background:#fff;color:inherit}` +
  `button{font:inherit;padding:.45rem .9rem;border:0;border-radius:6px;background:#1c1c1a;color:#f6f6f4;cursor:pointer}button:disabled{opacity:.5;cursor:default}` +
  `@media (prefers-color-scheme:dark){body{background:#181816;color:#ecece8}p,label{color:#a5a59e}input{background:#22221f;border-color:#3a3a35}button{background:#ecece8;color:#181816}}` +
  `</style>`;

export const ceremonyPage = (result: string, note: string, detail?: string): string =>
  `${HEAD}</head><body><main><h1 data-testid="auth-result">${escapeHtml(result)}</h1>` +
  (detail === undefined ? "" : `<p data-testid="auth-detail">${escapeHtml(detail)}</p>`) +
  `<p>${escapeHtml(note)}</p></main></body></html>`;

export interface PasskeyPageRoutes {
  readonly script: string;
  readonly done: string;
  readonly registerOptions: string;
  readonly verifyRegistration: string;
  readonly authenticateOptions: string;
  readonly verifyAuthentication: string;
}

/**
 * The passkey ceremony page. The button stays disabled until the script has loaded; in `register`
 * mode it submits a form with the (self-asserted) name and email. Everything the script needs is a
 * `data-` attribute here: no inline script, no value of the attempt.
 */
export const passkeyPage = (mode: PasskeyMode, routes: PasskeyPageRoutes, limits: { name: number; email: number }, detail?: string): string => {
  const copy = PASSKEY_COPY[mode];
  const data =
    `data-mode="${mode}" data-done="${escapeHtml(routes.done)}" data-register-options="${escapeHtml(routes.registerOptions)}" ` +
    `data-verify-registration="${escapeHtml(routes.verifyRegistration)}" data-authenticate-options="${escapeHtml(routes.authenticateOptions)}" ` +
    `data-verify-authentication="${escapeHtml(routes.verifyAuthentication)}" data-working="${escapeHtml(PASSKEY_COPY.working)}"`;
  const button = (type: "submit" | "button") => `<button type="${type}" data-testid="passkey-go" disabled>${escapeHtml(copy.button)}</button>`;
  const body =
    mode === "register"
      ? `<form>` +
        `<label>${escapeHtml(PASSKEY_COPY.name)}<input data-testid="passkey-name" name="name" autocomplete="name" required maxlength="${limits.name}"></label>` +
        `<label>${escapeHtml(PASSKEY_COPY.email)}<input data-testid="passkey-email" name="email" type="email" autocomplete="email" required maxlength="${limits.email}"></label>` +
        `${button("submit")}</form>`
      : `<div class="actions">${button("button")}</div>`;
  return (
    `${HEAD}<script type="module" src="${escapeHtml(routes.script)}"></script></head><body>` +
    `<main data-testid="passkey-ceremony" ${data}><h1>${escapeHtml(copy.title)}</h1>` +
    (detail === undefined ? "" : `<p data-testid="auth-detail">${escapeHtml(detail)}</p>`) +
    `<p>${escapeHtml(copy.note)}</p>${body}<p data-testid="passkey-status" role="status"></p></main></body></html>`
  );
};

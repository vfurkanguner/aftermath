/*
 * The ceremony pages the system browser shows (`/auth/*`): plain server-rendered HTML, no app
 * bundle. The result pages carry no script; the passkey page (Task 3) loads one script from this
 * origin (`/auth/assets/ceremony.js`) and has no inline script. The result line carries
 * `data-testid="auth-result"`. Names are escaped; no page ever shows a token or an attempt id.
 *
 * They look as the auth Worker's pages do (`infra/auth-worker/src/brand.ts`), which the same sign-in
 * goes through: the onyx and daylight themes by `prefers-color-scheme`, Inter where it is installed,
 * and nothing loaded from another address.
 */

export const PAGE_COPY = {
  signedIn: "You're signed in to Aftermath",
  signedInNote: "You can close this tab and go back to Aftermath.",
  refused: "This Mac can't use that account yet",
  refusedNote: "Sign out in Aftermath's Settings first. If this Mac signs in with a passkey, use it, then connect your account there.",
  didntFinish: "This sign-in didn't finish",
  didntFinishNote: "Close this tab and start again from Aftermath's Settings.",
  unavailable: "This sign-in method isn't available yet",
  passkeyAdded: "Passkey added",
  passkeyAddedNote: "You can sign in with it from Aftermath's Settings. You can close this tab.",
  accountLinked: "Account connected",
  accountLinkedNote: "This Mac's account now signs in with your Aftermath account too. You can close this tab.",
  pairVerified: "Your Aftermath account confirmed you",
  pairVerifiedNote: "You can close this tab and go back to Aftermath to finish pairing.",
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

/**
 * Where a sign-in through the auth Worker ends: the Worker's own branded page
 * (`infra/auth-worker/src/done.ts`), not this loopback origin. `/auth/done` settles the attempt and
 * clears the cookies here, then redirects there with one word of this list: never a token, a code,
 * a name or an email (the page reads nothing from this Mac).
 */
export const WORKER_DONE_PATH = "/done";
export const WORKER_DONE_RESULT_PARAM = "result";
export type WorkerDoneResult = "signed-in" | "linked" | "pair-verified" | "refused" | "cancelled" | "failed";

export const workerDoneUrl = (authUrl: string, result: WorkerDoneResult): string => {
  const url = new URL(WORKER_DONE_PATH, authUrl);
  url.searchParams.set(WORKER_DONE_RESULT_PARAM, result);
  return url.toString();
};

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

/** A 256-unit line icon, as the Worker's pages draw theirs. */
const icon = (paths: string): string =>
  `<svg viewBox="0 0 256 256" width="28" height="28" fill="none" stroke="currentColor" stroke-width="16" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

const ICONS = {
  /** The app icon's mark (apps/desktop/build/icon.svg). */
  mark: `<svg viewBox="256 380 512 350" width="35" height="24" fill="none" stroke="currentColor" stroke-linecap="round" aria-hidden="true"><path d="M352 560 A160 160 0 0 1 672 560" stroke-width="40"/><path d="M276 560 H748" stroke-width="40"/><path d="M372 640 H652" stroke-width="32" stroke-opacity=".6"/><path d="M444 708 H580" stroke-width="28" stroke-opacity=".3"/><path d="M440 560 A72 72 0 0 1 584 560 Z" fill="currentColor" stroke="none"/></svg>`,
  done: icon(`<path d="m64 136 44 44 88-96"/>`),
  alert: icon(`<circle cx="128" cy="128" r="96"/><path d="M128 80v56"/><circle cx="128" cy="172" r="4" fill="currentColor"/>`),
} as const;

const KEY_ICON = `<svg viewBox="0 0 256 256" width="18" height="18" fill="none" stroke="currentColor" stroke-width="18" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="92" cy="164" r="52"/><path d="m129 127 87-87M176 80l32 32M152 104l20 20"/></svg>`;

const STYLE =
  `:root{color-scheme:light dark;--bg:#fff;--surface:#f7f7f8;--surface-2:#ececee;--line:#dedee2;--text:#1d1d1f;--muted:#67676c;--signal:#0071e3;--ok:#1a6e2f;--warn:#b25e00;--dot:rgb(0 0 0 / .12)}` +
  `@media (prefers-color-scheme:dark){:root{--bg:#000;--surface:#121212;--surface-2:#1c1c1c;--line:#262626;--text:#f2f2f2;--muted:#9a9a9a;--signal:#3d9bff;--ok:#22c55e;--warn:#f59e0b;--dot:rgb(255 255 255 / .14)}}` +
  `*{box-sizing:border-box}html{background:var(--bg)}` +
  `body{margin:0;min-height:100vh;display:grid;place-items:center;padding:56px 20px;background:var(--bg);color:var(--text);font:14px/20px Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased;overflow-x:hidden}` +
  `body::before{content:"";position:fixed;inset:0;background-image:radial-gradient(var(--dot) 1px,transparent 1.2px);background-size:18px 18px;-webkit-mask-image:radial-gradient(ellipse 60% 70% at 50% 40%,#000 0%,transparent 75%);mask-image:radial-gradient(ellipse 60% 70% at 50% 40%,#000 0%,transparent 75%);pointer-events:none}` +
  `body::after{content:"";position:fixed;left:50%;top:-260px;width:1100px;height:620px;transform:translateX(-50%);border-radius:50%;background:radial-gradient(closest-side,color-mix(in srgb,var(--signal) 16%,transparent),transparent);pointer-events:none}` +
  `main{position:relative;z-index:1;width:100%;max-width:380px;display:flex;flex-direction:column;align-items:center;gap:24px;text-align:center}` +
  `.icon{width:64px;height:64px;display:inline-flex;align-items:center;justify-content:center;border-radius:16px;background:linear-gradient(180deg,color-mix(in srgb,var(--text) 14%,transparent),color-mix(in srgb,var(--text) 4%,transparent));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--text) 16%,transparent),0 12px 32px rgb(0 0 0 / .18)}` +
  `.icon-done,.icon-alert{--tone:var(--ok);border-radius:18px;color:var(--tone);background:color-mix(in srgb,var(--tone) 12%,var(--surface));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--tone) 32%,transparent)}.icon-alert{--tone:var(--warn)}` +
  `.head{display:flex;flex-direction:column;gap:8px}h1{margin:0;font-size:26px;line-height:32px;font-weight:600;letter-spacing:-.015em;text-wrap:balance}p{margin:0;color:var(--muted);text-wrap:pretty;overflow-wrap:anywhere}` +
  `.who{max-width:100%;padding:7px 14px;border-radius:10px;background:var(--surface);box-shadow:inset 0 0 0 1px var(--line);color:var(--text);font-size:13px;line-height:18px}` +
  `form,.actions{display:flex;flex-direction:column;gap:14px;width:100%}label{display:flex;flex-direction:column;gap:6px;font-size:13px;line-height:18px;font-weight:500;text-align:left}` +
  `input{width:100%;height:42px;padding:0 12px;border:0;border-radius:10px;background:var(--surface);box-shadow:inset 0 0 0 1px var(--line);color:var(--text);font:inherit;font-size:14px;font-weight:400}` +
  `input:focus{outline:none;box-shadow:inset 0 0 0 1px var(--signal),0 0 0 3px color-mix(in srgb,var(--signal) 25%,transparent)}` +
  `button{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;height:42px;padding:0 16px;border:0;border-radius:10px;font:inherit;font-weight:500;color:var(--bg);background:var(--text);cursor:pointer;transition:background-color .12s}form button{margin-top:4px}` +
  `button:hover{background:color-mix(in srgb,var(--text) 86%,var(--bg))}button:focus-visible{outline:2px solid var(--signal);outline-offset:2px}button:disabled{opacity:.6;cursor:default}` +
  `.spin{display:none;width:16px;height:16px;border-radius:50%;border:2px solid color-mix(in srgb,currentColor 30%,transparent);border-top-color:currentColor;animation:spin .8s linear infinite}` +
  `button[aria-busy=true] svg{display:none}button[aria-busy=true] .spin{display:block}@keyframes spin{to{transform:rotate(1turn)}}@media (prefers-reduced-motion:reduce){.spin{animation-duration:3s}}` +
  // Always one line high, so the page does not move when the browser's own dialog comes up.
  `.status{min-height:18px;margin-top:-10px;font-size:13px;line-height:18px}`;

const head = (title: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
  `<meta name="color-scheme" content="light dark"><title>${escapeHtml(title)} · Aftermath</title><style>${STYLE}</style>`;

const iconTile = (name: keyof typeof ICONS): string => `<span class="icon icon-${name}">${ICONS[name]}</span>`;
const detailLine = (detail: string | undefined): string =>
  detail === undefined ? "" : `<p class="who" data-testid="auth-detail">${escapeHtml(detail)}</p>`;

/** The results that did not get there; every other one did. */
const NOT_DONE: ReadonlySet<string> = new Set([PAGE_COPY.refused, PAGE_COPY.didntFinish, PAGE_COPY.unavailable]);

export const ceremonyPage = (result: string, note: string, detail?: string): string =>
  `${head(result)}</head><body><main>${iconTile(NOT_DONE.has(result) ? "alert" : "done")}` +
  `<div class="head"><h1 data-testid="auth-result">${escapeHtml(result)}</h1><p>${escapeHtml(note)}</p></div>${detailLine(detail)}</main></body></html>`;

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
  const button = (type: "submit" | "button") => `<button type="${type}" data-testid="passkey-go" disabled>${KEY_ICON}<span class="spin" aria-hidden="true"></span><span>${escapeHtml(copy.button)}</span></button>`;
  const body =
    mode === "register"
      ? `<form>` +
        `<label>${escapeHtml(PASSKEY_COPY.name)}<input data-testid="passkey-name" name="name" autocomplete="name" required maxlength="${limits.name}"></label>` +
        `<label>${escapeHtml(PASSKEY_COPY.email)}<input data-testid="passkey-email" name="email" type="email" autocomplete="email" required maxlength="${limits.email}"></label>` +
        `${button("submit")}</form>`
      : `<div class="actions">${button("button")}</div>`;
  return (
    `${head(copy.title)}<script type="module" src="${escapeHtml(routes.script)}"></script></head><body>` +
    `<main data-testid="passkey-ceremony" ${data}>${iconTile("mark")}<div class="head"><h1>${escapeHtml(copy.title)}</h1><p>${escapeHtml(copy.note)}</p></div>` +
    `${detailLine(detail)}${body}<p class="status" data-testid="passkey-status" role="status"></p></main></body></html>`
  );
};

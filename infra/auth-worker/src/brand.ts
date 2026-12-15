/*
 * Aftermath's look for the Worker's pages and emails: the onyx (dark) and daylight (light) themes
 * of the app and getaftermath.co, Inter with the system stack as fallback (no web font is loaded),
 * the app icon, and the Apple and Google marks inline as SVG. Pages follow `prefers-color-scheme`.
 * Nothing here loads anything from another origin, so the pages' CSP stays `default-src 'none'`
 * with inline styles only.
 */

import { escapeHtml as escape } from "./http.js";

const FONT = `Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,Roboto,"Helvetica Neue",Arial,sans-serif`;

/** The app icon's mark (apps/landing/public/favicon.svg), drawn in `currentColor`. */
const MARK = `<svg viewBox="256 380 512 350" width="35" height="24" fill="none" stroke="currentColor" stroke-linecap="round" aria-hidden="true"><path d="M352 560 A160 160 0 0 1 672 560" stroke-width="48"/><path d="M276 560 H748" stroke-width="48"/><path d="M372 640 H652" stroke-width="40" stroke-opacity="0.6"/><path d="M440 560 A72 72 0 0 1 584 560 Z" fill="currentColor" stroke="none"/></svg>`;

/** Apple's logo, as Sign in with Apple's guidelines use it: one colour, the button's text colour. */
export const APPLE_MARK = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43zm4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.323-4.63-2.323-7.28 0-4.28 2.797-6.55 5.552-6.55 1.448 0 2.675.95 3.6.95.865 0 2.222-1.01 3.902-1.01.613 0 2.886.06 4.374 2.19-.13.09-2.383 1.37-2.383 4.19 0 3.26 2.854 4.42 2.955 4.45z"/></svg>`;

/** Google's standard four-colour "G", as Google's sign-in branding guidelines require it (never recoloured). */
export const GOOGLE_MARK = `<svg viewBox="0 0 48 48" width="18" height="18" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>`;

const MAIL_ICON = `<svg viewBox="0 0 256 256" width="28" height="28" fill="none" stroke="currentColor" stroke-width="16" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M32 56h192v136a8 8 0 0 1-8 8H40a8 8 0 0 1-8-8Z"/><path d="m224 56-96 88-96-88"/></svg>`;
const ALERT_ICON = `<svg viewBox="0 0 256 256" width="28" height="28" fill="none" stroke="currentColor" stroke-width="16" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="128" cy="128" r="96"/><path d="M128 80v56"/><circle cx="128" cy="172" r="4" fill="currentColor"/></svg>`;
const CLOCK_ICON = `<svg viewBox="0 0 256 256" width="28" height="28" fill="none" stroke="currentColor" stroke-width="16" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="128" cy="128" r="96"/><path d="M128 72v56h56"/></svg>`;
const ARROW_ICON = `<svg viewBox="0 0 256 256" width="16" height="16" fill="none" stroke="currentColor" stroke-width="20" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M40 128h176M144 56l72 72-72 72"/></svg>`;

export type PageIcon = "mark" | "mail" | "alert" | "clock";
const ICONS: Record<PageIcon, string> = { mark: MARK, mail: MAIL_ICON, alert: ALERT_ICON, clock: CLOCK_ICON };

const STYLE = `
:root{color-scheme:light dark;--bg:#fff;--surface:#f7f7f8;--surface-2:#ececee;--line:#dedee2;--text:#1d1d1f;--muted:#67676c;--signal:#0071e3;--danger:#c62828;--warn:#b25e00;--dot:rgb(0 0 0 / .12)}
@media (prefers-color-scheme:dark){:root{--bg:#000;--surface:#121212;--surface-2:#1c1c1c;--line:#262626;--text:#f2f2f2;--muted:#9a9a9a;--signal:#3d9bff;--danger:#f26969;--warn:#f59e0b;--dot:rgb(255 255 255 / .14)}}
*{box-sizing:border-box}
html{background:var(--bg)}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:56px 20px 88px;background:var(--bg);color:var(--text);font:14px/20px ${FONT};-webkit-font-smoothing:antialiased;position:relative;overflow-x:hidden}
body::before{content:"";position:fixed;inset:0;background-image:radial-gradient(var(--dot) 1px,transparent 1.2px);background-size:18px 18px;-webkit-mask-image:radial-gradient(ellipse 60% 70% at 50% 40%,#000 0%,transparent 75%);mask-image:radial-gradient(ellipse 60% 70% at 50% 40%,#000 0%,transparent 75%);pointer-events:none}
body::after{content:"";position:fixed;left:50%;top:-260px;width:1100px;height:620px;transform:translateX(-50%);border-radius:50%;background:radial-gradient(closest-side,color-mix(in srgb,var(--signal) 16%,transparent),transparent);pointer-events:none}
main{position:relative;z-index:1;width:100%;max-width:380px;display:flex;flex-direction:column;align-items:center;gap:24px;text-align:center}
.icon{width:64px;height:64px;display:inline-flex;align-items:center;justify-content:center;border-radius:16px;color:var(--text);background:linear-gradient(180deg,color-mix(in srgb,var(--text) 14%,transparent),color-mix(in srgb,var(--text) 4%,transparent));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--text) 16%,transparent),0 12px 32px rgb(0 0 0 / .18)}
.icon-mail{border-radius:18px;color:var(--signal);background:color-mix(in srgb,var(--signal) 14%,var(--surface));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--signal) 35%,transparent)}
.icon-alert,.icon-clock{border-radius:18px;color:var(--warn);background:color-mix(in srgb,var(--warn) 12%,var(--surface));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--warn) 32%,transparent)}
.head{display:flex;flex-direction:column;gap:8px}
h1{margin:0;font-size:26px;line-height:32px;font-weight:600;letter-spacing:-.015em}
.lead{margin:0;color:var(--muted)}
.lead strong{color:var(--text);font-weight:500}
.actions,form{display:flex;flex-direction:column;gap:10px;width:100%;margin:0}
.btn,button{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;height:42px;padding:0 16px;border:0;border-radius:10px;font:inherit;font-size:14px;font-weight:500;text-decoration:none;cursor:pointer;color:var(--text);background:var(--surface);box-shadow:inset 0 0 0 1px var(--line);transition:background-color .12s}
.btn:hover,button:hover{background:var(--surface-2)}
.btn:focus-visible,button:focus-visible{outline:2px solid var(--signal);outline-offset:2px}
.btn-solid,button.btn-solid{background:var(--text);color:var(--bg);box-shadow:none}
.btn-solid:hover,button.btn-solid:hover{background:color-mix(in srgb,var(--text) 86%,var(--bg))}
.or{display:flex;align-items:center;gap:12px;margin:6px 0;font-size:12px;color:var(--muted)}
.or::before,.or::after{content:"";flex:1;height:1px;background:var(--line)}
input{width:100%;height:42px;padding:0 12px;border:0;border-radius:10px;background:var(--surface);box-shadow:inset 0 0 0 1px var(--line);color:var(--text);font:inherit;font-size:14px;text-align:left}
input::placeholder{color:var(--muted)}
input:focus{outline:none;box-shadow:inset 0 0 0 1px var(--signal),0 0 0 3px color-mix(in srgb,var(--signal) 25%,transparent)}
.error{margin:0;width:100%;padding:10px 12px;border-radius:10px;color:var(--danger);background:color-mix(in srgb,var(--danger) 10%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--danger) 30%,transparent);font-size:13px;line-height:18px;text-align:left}
.next{display:flex;align-items:flex-start;gap:10px;width:100%;margin:0;padding:12px 14px;border-radius:10px;background:var(--surface);box-shadow:inset 0 0 0 1px var(--line);color:var(--text);font-size:13px;line-height:18px;text-align:left}
.next svg{flex:none;margin-top:1px;color:var(--signal)}
.note{margin:0;font-size:12px;line-height:16px;color:var(--muted)}
.note a,footer a{color:inherit;text-decoration:none}
.note a:hover,footer a:hover{color:var(--text);text-decoration:underline}
footer{position:absolute;z-index:1;left:0;right:0;bottom:24px;display:flex;justify-content:center;gap:16px;font-size:12px;color:var(--muted)}
`;

export interface PageParts {
  title: string;
  /** The title's `data-testid` (the sign-in's end page carries the app's `auth-result`). */
  titleTestId?: string;
  /**
   * A link the page opens as soon as it loads (a `<meta http-equiv="refresh">`, so no script and
   * the CSP stays `default-src 'none'`): the app's own scheme, which the browser asks to open.
   */
  openOnLoad?: string;
  /** Plain text under the title; escaped here. */
  lead?: string;
  /** Lead HTML, already escaped by the caller (for a bold address, say). Wins over `lead`. */
  leadHtml?: string;
  icon?: PageIcon;
  /** An error shown above the form, plain text; escaped here. */
  error?: string;
  /** Buttons, forms, inputs: HTML already escaped by the caller. */
  body?: string;
  /** The next step, plain text; escaped here and shown in a callout with an arrow. */
  next?: string;
  /** A small line under everything, HTML already escaped by the caller. */
  note?: string;
}

export const pageHtml = (parts: PageParts): string => {
  const icon = parts.icon ?? "mark";
  const lead = parts.leadHtml ?? (parts.lead === undefined ? "" : escape(parts.lead));
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light dark">${parts.openOnLoad === undefined ? "" : `<meta http-equiv="refresh" content="0;url=${escape(parts.openOnLoad)}">`}<title>${escape(parts.title)} · Aftermath</title>
<style>${STYLE}</style></head><body>
<main>
<span class="icon icon-${icon}">${ICONS[icon]}</span>
<div class="head"><h1${parts.titleTestId === undefined ? "" : ` data-testid="${escape(parts.titleTestId)}"`}>${escape(parts.title)}</h1>${lead === "" ? "" : `<p class="lead">${lead}</p>`}</div>
${parts.error === undefined ? "" : `<p class="error" role="alert">${escape(parts.error)}</p>\n`}${parts.body ?? ""}
${parts.next === undefined ? "" : `<p class="next">${ARROW_ICON}<span>${escape(parts.next)}</span></p>`}
${parts.note === undefined ? "" : `<p class="note">${parts.note}</p>`}
</main>
<footer><a href="https://getaftermath.co">Aftermath</a><a href="https://getaftermath.co/privacy">Privacy</a><a href="https://getaftermath.co/terms">Terms</a></footer>
</body></html>`;
};

export const appleButton = (href: string, label: string): string => `<a class="btn btn-solid" href="${href}">${APPLE_MARK}<span>${escape(label)}</span></a>`;
export const googleButton = (href: string, label: string): string => `<a class="btn" href="${href}">${GOOGLE_MARK}<span>${escape(label)}</span></a>`;

// ---- email -------------------------------------------------------------------------------------

/*
 * Emails: one 480px column, light by default with inline styles (what every client keeps), and a
 * `prefers-color-scheme: dark` block for clients that honour it (Apple Mail, iOS Mail, Outlook for
 * Mac). The app icon is the site's own PNG (SVG does not show in Gmail or Outlook); with images off,
 * its alt text reads "Aftermath".
 */

export const EMAIL_ICON_URL = "https://getaftermath.co/apple-touch-icon.png";

const EMAIL_STYLE = `
@media (prefers-color-scheme:dark){
.am-bg{background:#000!important}
.am-card{background:#121212!important;border-color:#262626!important}
.am-text{color:#f2f2f2!important}
.am-muted{color:#9a9a9a!important}
.am-btn{background:#f2f2f2!important;color:#000!important}
.am-box{background:#1c1c1c!important;border-color:#262626!important}
.am-rule{border-color:#262626!important}
}
:root{color-scheme:light dark;supported-color-schemes:light dark}
`;

const T = "color:#1d1d1f";
const M = "color:#67676c";

export interface EmailParts {
  /** The inbox preview line, plain text. */
  preheader: string;
  /** Plain text; escaped here. */
  heading: string;
  /** The body: HTML already escaped by the caller, built with `emailParagraph` and `emailList`. */
  body: string;
  button?: { href: string; label: string };
  /** HTML after the button, inside the card, already escaped by the caller. */
  after?: string;
  /** The small print at the bottom, HTML already escaped by the caller. */
  footer: string;
}

export const emailParagraph = (html: string, muted = false): string =>
  `<p class="${muted ? "am-muted" : "am-text"}" style="margin:0 0 16px;font-size:15px;line-height:22px;${muted ? M : T}">${html}</p>`;

/** A list in a box; `mark` is ✓ or ✕ shown before each (plain text) line. */
export const emailList = (heading: string, lines: string[], mark: "✓" | "✕"): string =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="am-box" style="margin:0 0 16px;border:1px solid #dedee2;border-radius:10px;background:#f7f7f8;border-collapse:separate"><tr><td style="padding:14px 16px">` +
  `<p class="am-text" style="margin:0 0 8px;font-size:14px;line-height:20px;font-weight:600;${T}">${escape(heading)}</p>` +
  lines
    .map(
      (line) =>
        `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr><td valign="top" style="width:20px;padding:2px 0;font-size:14px;line-height:20px;color:${mark === "✓" ? "#1f9d55" : "#c62828"}">${mark}</td><td valign="top" class="am-text" style="padding:2px 0;font-size:14px;line-height:20px;${T}">${escape(line)}</td></tr></table>`,
    )
    .join("") +
  `</td></tr></table>`;

export const emailHtml = (parts: EmailParts): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${escape(parts.heading)}</title>
<style>${EMAIL_STYLE}</style></head>
<body class="am-bg" style="margin:0;padding:0;background:#f5f5f7;font-family:${FONT.replace(/"/g, "'")}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escape(parts.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="am-bg" style="background:#f5f5f7"><tr><td align="center" style="padding:40px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px">
<tr><td style="padding:0 0 20px 4px"><img src="${EMAIL_ICON_URL}" width="40" height="40" alt="Aftermath" style="display:block;border:0;border-radius:10px"></td></tr>
<tr><td class="am-card" style="padding:32px;background:#ffffff;border:1px solid #dedee2;border-radius:16px">
<h1 class="am-text" style="margin:0 0 16px;font-size:22px;line-height:28px;font-weight:600;letter-spacing:-.01em;${T}">${escape(parts.heading)}</h1>
${parts.body}
${
  parts.button === undefined
    ? ""
    : `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 20px"><tr><td class="am-btn" style="border-radius:10px;background:#1d1d1f"><a class="am-btn" href="${escape(parts.button.href)}" style="display:inline-block;padding:12px 22px;border-radius:10px;background:#1d1d1f;color:#ffffff;font-size:15px;line-height:20px;font-weight:600;text-decoration:none">${escape(parts.button.label)}</a></td></tr></table>`
}
${parts.after ?? ""}
</td></tr>
<tr><td class="am-muted" style="padding:20px 4px 0;font-size:12px;line-height:18px;${M}">${parts.footer}</td></tr>
</table>
</td></tr></table>
</body></html>`;

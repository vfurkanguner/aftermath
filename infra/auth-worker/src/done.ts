import type { Ctx } from "./context.js";
import { BACK_TO_APP, page } from "./http.js";

/*
 * `GET /done?result=<outcome>`: where a desktop sign-in ends. The app's loopback listener takes the
 * code (RFC 8252), finishes the sign-in on the Mac, then sends the browser here so the tab ends on
 * a page in Aftermath's look instead of `http://localhost:<port>/auth/done`.
 *
 * The page reads nothing from the Mac and nothing secret from the URL: `result` is one word of a
 * fixed list (anything else reads as "didn't finish"), never a token, a code, a name or an email.
 * Its words are the app's own ceremony pages' (`packages/server/src/auth/ceremony-page.ts`), and its
 * title carries the same `data-testid="auth-result"`.
 *
 * A sign-in that went through opens the app at once (the browser shows its own "Open Aftermath?"
 * prompt, the way most desktop apps hand back); the button is the same link, for a dismissed or
 * blocked prompt. A page that did not go through only offers the button.
 */

export const DONE_PATH = "/done";
export const DONE_RESULT_PARAM = "result";

/**
 * The app's own scheme (the desktop app registers it, like the iPhone app): this one link only
 * brings Aftermath to the front. It carries nothing; the app ignores every other `aftermath://` path.
 */
export const OPEN_APP_URL = "aftermath://signed-in";
export const OPEN_APP_LABEL = "Open Aftermath";

export const DONE_RESULTS = ["signed-in", "linked", "pair-verified", "refused", "cancelled", "failed"] as const;
export type DoneResult = (typeof DONE_RESULTS)[number];

interface DoneCopy {
  title: string;
  lead: string;
  icon: "mark" | "alert";
  next?: string;
}

export const DONE_COPY: Record<DoneResult, DoneCopy> = {
  "signed-in": { title: "You're signed in to Aftermath", lead: "You can close this tab and go back to Aftermath.", icon: "mark" },
  linked: { title: "Account connected", lead: "This Mac's account now signs in with your Aftermath account too. You can close this tab.", icon: "mark" },
  "pair-verified": { title: "Your Aftermath account confirmed you", lead: "You can close this tab and go back to Aftermath to finish pairing.", icon: "mark" },
  refused: {
    title: "This Mac can't use that account yet",
    lead: "Another account is signed in on this Mac, or it signs in with a passkey.",
    icon: "alert",
    next: "Go back to Aftermath and sign out in Settings, or sign in with the passkey and connect this account there.",
  },
  cancelled: { title: "This sign-in didn't finish", lead: "The sign-in was cancelled before it reached Aftermath.", icon: "alert", next: BACK_TO_APP },
  failed: { title: "This sign-in didn't finish", lead: "Aftermath could not finish the sign-in on this Mac.", icon: "alert", next: BACK_TO_APP },
};

const resultOf = (value: string | null): DoneResult => ((DONE_RESULTS as readonly string[]).includes(value ?? "") ? (value as DoneResult) : "failed");

export const donePage = (ctx: Ctx): Response => donePageFor(ctx.url);

/** The page for a `/done` URL (also what the e2e fake Worker serves, so the specs land on this page). */
export const donePageFor = (url: URL): Response => {
  const copy = DONE_COPY[resultOf(url.searchParams.get(DONE_RESULT_PARAM))];
  const open = `<div class="actions"><a class="btn${copy.icon === "mark" ? " btn-solid" : ""}" data-testid="open-aftermath" href="${OPEN_APP_URL}">${OPEN_APP_LABEL}</a></div>`;
  return page(200, { title: copy.title, titleTestId: "auth-result", ...(copy.icon === "mark" ? { openOnLoad: OPEN_APP_URL } : {}), lead: copy.lead, icon: copy.icon, body: open, ...(copy.next === undefined ? {} : { next: copy.next }) });
};

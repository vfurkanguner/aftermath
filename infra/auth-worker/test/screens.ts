import { inviteEmail } from "../src/cloud/teams.js";
import { DONE_COPY, DONE_RESULTS } from "../src/done.js";
import { BACK_TO_APP } from "../src/http.js";
import { DESKTOP_REDIRECT, pkce, setup } from "./harness.js";

/*
 * Every page the Worker serves and both emails it sends, each reached through the real routes
 * (`pages.test.ts` checks them; the e2e `auth-worker-pages-look-like-aftermath` screenshots them
 * in light and dark).
 */

type World = Awaited<ReturnType<typeof setup>>;
const NAVIGATION = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };

export const authorize = async (w: World, extra: Record<string, string> = {}): Promise<Response> => {
  const { challenge } = await pkce();
  return w.call(
    w.authorizeQuery({ client_id: "aftermath-desktop", redirect_uri: DESKTOP_REDIRECT, response_type: "code", scope: "openid email", state: "st", code_challenge: challenge, code_challenge_method: "S256", ...extra }),
    { headers: NAVIGATION },
  );
};

export const sealedOf = async (w: World): Promise<string> => /name="request" value="([^"]+)"/.exec(await (await authorize(w, { provider: "email" })).text())![1]!;

export interface Screen {
  /** `NN-<screen>`: the screenshot's name. */
  name: string;
  status: number;
  title: string;
  /** Text of the page's next step (`<p class="next">`), when it has one. */
  next?: string;
  response: () => Promise<Response>;
}

const sendTo = async (w: World, email = "ada@example.com"): Promise<Response> => w.form("/email/start", { request: await sealedOf(w), email });

export const SCREENS: Screen[] = [
  { name: "01-sign-in", status: 200, title: "Sign in to Aftermath", response: async () => authorize(await setup()) },
  { name: "02-email-form", status: 200, title: "Email me a link", response: async () => authorize(await setup(), { provider: "email" }) },
  { name: "03-check-inbox", status: 200, title: "Check your inbox", next: "Open the link on this device", response: async () => sendTo(await setup()) },
  {
    name: "04-email-confirm",
    status: 200,
    title: "Sign in to Aftermath",
    next: "Aftermath opens and you are signed in",
    response: async () => {
      const w = await setup();
      await sendTo(w);
      return w.call(`/email/verify?token=${/token=([A-Za-z0-9_-]+)/.exec(w.mail.at(-1)!.text)![1]!}`);
    },
  },
  { name: "05-sign-in-refused", status: 400, title: "Sign-in refused", next: BACK_TO_APP, response: async () => authorize(await setup(), { client_id: "evil" }) },
  { name: "06-sign-in-unavailable", status: 404, title: "Sign-in unavailable", next: "pick another way", response: async () => (await setup({ GOOGLE_CLIENT_SECRET: undefined })).call("/callback/google") },
  { name: "07-sign-in-expired", status: 400, title: "Sign-in expired", next: BACK_TO_APP, response: async () => (await setup()).call("/start/google?request=stale") },
  {
    name: "08-sign-in-failed",
    status: 502,
    title: "Sign-in failed",
    next: BACK_TO_APP,
    response: async () => {
      const w = await setup();
      w.google.identity = { sub: "g-9", aud: "someone-else" } as never;
      return (await w.webSignIn("google")).back;
    },
  },
  { name: "09-link-expired", status: 400, title: "Link expired", next: "ask for a new link", response: async () => (await setup()).form("/email/verify", { token: "x".repeat(43) }) },
  {
    name: "10-email-not-sent",
    status: 502,
    title: "Email not sent",
    next: "Try again in a moment",
    response: async () => {
      const w = await setup();
      w.env.EMAIL!.send = async () => {
        throw new Error("provider down");
      };
      return sendTo(w);
    },
  },
  {
    name: "11-too-many-links",
    status: 429,
    title: "Too many links",
    next: "Wait a few minutes",
    response: async () => {
      const w = await setup();
      w.limits.email = false;
      return sendTo(w);
    },
  },
  { name: "12-not-set-up", status: 503, title: "Not set up", next: "Try again in a few minutes", response: async () => (await setup({ SIGNING_KEY: "not a key" })).call("/authorize") },
  {
    name: "13-no-way-to-sign-in",
    status: 503,
    title: "Sign in to Aftermath",
    next: "keep working without an account",
    response: async () => authorize(await setup({ GOOGLE_CLIENT_SECRET: undefined, EMAIL_ENABLED: "0", APPLE_PRIVATE_KEY: "" })),
  },
  // Where a desktop sign-in ends (`/done`, after the app's loopback step): one per outcome.
  ...DONE_RESULTS.map(
    (result, i): Screen => ({
      name: `${16 + i}-done-${result}`,
      status: 200,
      title: DONE_COPY[result].title,
      ...(DONE_COPY[result].next === undefined ? {} : { next: DONE_COPY[result].next }),
      response: async () => (await setup()).call(`/done?result=${result}`),
    }),
  ),
];

/** Both emails' HTML parts, as sent. */
export const EMAILS: { name: string; html: () => Promise<string> }[] = [
  {
    name: "14-email-sign-in",
    html: async () => {
      const w = await setup();
      await sendTo(w);
      return w.mail.at(-1)!.html;
    },
  },
  {
    name: "15-email-invite",
    html: async () =>
      inviteEmail(
        "ada@example.com",
        "Lab",
        "bob@example.com",
        ["Run commands and change files on the team's machine in: Web app", "Use the accounts connected there", "See the team's shared boards"],
        ["See projects you were not given", "Change the team or invite people"],
      ).html,
  },
];

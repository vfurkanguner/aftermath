/// <reference lib="dom" />
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";

/*
 * The passkey ceremony page's script (Task 3), served at `/auth/assets/ceremony.js` and bundled
 * into the server as a string (`vite.config.ts`, `aftermath-ceremony-bundle`). Plain DOM, no React,
 * no imports but `@simplewebauthn/browser`: everything it needs (the mode and the routes) is on the
 * page's `passkey-ceremony` element, which the server renders.
 *
 * - `register`: passkey-first sign-up (this Mac has no owner): the name and email go as Better
 *   Auth's `context`, the passkey is made, and the server makes the account and its session.
 * - `add`: a passkey for the account signed in on this Mac.
 * - `authenticate`: sign in with a passkey.
 *
 * It never sees an attempt id or a session token: the attempt rides in an HttpOnly cookie, and
 * the verify answer is `{ ok: true }` only. On success or failure it goes to `/auth/done`, which
 * says how it ended and clears every cookie.
 */

type Mode = "register" | "add" | "authenticate";

const root = document.querySelector<HTMLElement>("[data-testid=passkey-ceremony]");
const go = document.querySelector<HTMLButtonElement>("[data-testid=passkey-go]");
const status = document.querySelector<HTMLElement>("[data-testid=passkey-status]");
const nameField = document.querySelector<HTMLInputElement>("[data-testid=passkey-name]");
const emailField = document.querySelector<HTMLInputElement>("[data-testid=passkey-email]");

const say = (text: string): void => {
  if (status !== null) status.textContent = text;
};

const failed = (done: string): void => {
  window.location.assign(`${done}?error=passkey_failed`);
};

const getJson = async (url: string): Promise<unknown> => {
  const res = await fetch(url, { credentials: "same-origin", cache: "no-store" });
  if (!res.ok) throw new Error(`options ${res.status}`);
  return res.json();
};

const postJson = async (url: string, body: unknown): Promise<void> => {
  const res = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`verify ${res.status}`);
};

const run = async (mode: Mode, data: DOMStringMap): Promise<void> => {
  const done = data.done ?? "/auth/done";
  if (mode === "authenticate") {
    const optionsJSON = (await getJson(data.authenticateOptions ?? "")) as Parameters<typeof startAuthentication>[0]["optionsJSON"];
    const response = await startAuthentication({ optionsJSON });
    await postJson(data.verifyAuthentication ?? "", { response });
  } else {
    let url = data.registerOptions ?? "";
    if (mode === "register") {
      const account = { name: nameField?.value.trim() ?? "", email: emailField?.value.trim() ?? "" };
      url = `${url}?context=${encodeURIComponent(JSON.stringify(account))}`;
    }
    const optionsJSON = (await getJson(url)) as Parameters<typeof startRegistration>[0]["optionsJSON"];
    const response = await startRegistration({ optionsJSON });
    await postJson(data.verifyRegistration ?? "", { response });
  }
  window.location.assign(done);
};

if (root !== null && go !== null) {
  const data = root.dataset;
  const mode = data.mode as Mode;
  const form = go.form;
  const start = (event: Event): void => {
    event.preventDefault();
    if (form !== null && !form.reportValidity()) return;
    go.disabled = true;
    go.setAttribute("aria-busy", "true");
    say(data.working ?? "");
    run(mode, data).catch(() => failed(data.done ?? "/auth/done"));
  };
  if (form !== null) form.addEventListener("submit", start);
  else go.addEventListener("click", start);
  go.disabled = false;
}

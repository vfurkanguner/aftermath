/* Responses: every one is `no-store`, never framed, never sniffed, and never logged. */

import { type PageParts, pageHtml } from "./brand.js";

const BASE_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

// Pages post only to this Worker; the email link's form ends in a redirect to the app, which
// `form-action` also governs, so the two clients' redirect targets are listed.
const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' http://127.0.0.1:* http://localhost:* aftermath:; frame-ancestors 'none'; base-uri 'none'";

export const headers = (extra: Record<string, string> = {}): Headers => new Headers({ ...BASE_HEADERS, ...extra });

export const json = (status: number, body: unknown, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: headers({ "content-type": "application/json", ...extra }) });

export const oauthError = (status: number, error: string, description?: string): Response =>
  json(status, description === undefined ? { error } : { error, error_description: description });

export const redirect = (location: string, status = 303, cookies: string[] = []): Response => {
  const h = headers({ location });
  for (const cookie of cookies) h.append("set-cookie", cookie);
  return new Response(null, { status, headers: h });
};

export const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** One page in Aftermath's look (`brand.ts`); see `PageParts` for which parts are escaped there. `formTo`: one more origin its form may end at. */
export const page = (status: number, parts: PageParts, cookies: string[] = [], formTo = ""): Response => {
  const h = headers({ "content-type": "text/html; charset=utf-8", "content-security-policy": formTo === "" ? PAGE_CSP : PAGE_CSP.replace("form-action 'self'", `form-action 'self' ${formTo}`) });
  for (const cookie of cookies) h.append("set-cookie", cookie);
  return new Response(pageHtml(parts), { status, headers: h });
};

/** The usual last step on a page that ends a sign-in. */
export const BACK_TO_APP = "Go back to Aftermath and choose Sign in to start again.";
/** The last step on a page for a way to sign in this server does not offer. */
export const ANOTHER_WAY = "Go back to Aftermath, choose Sign in and pick another way.";

export const notFound = (): Response => json(404, { error: "not_found" });

export const clientIp = (request: Request): string => request.headers.get("cf-connecting-ip") ?? "unknown";

export const cookieValue = (request: Request, name: string): string | undefined => {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
};

/** A form body (`application/x-www-form-urlencoded` or multipart), or null when it is not one. */
export const formOf = async (request: Request): Promise<URLSearchParams | null> => {
  const type = request.headers.get("content-type") ?? "";
  if (type.startsWith("application/x-www-form-urlencoded")) {
    const text = await request.text().catch(() => null);
    return text === null || text.length > 65536 ? null : new URLSearchParams(text);
  }
  if (type.startsWith("multipart/form-data")) {
    const form = await request.formData().catch(() => null);
    if (form === null) return null;
    const params = new URLSearchParams();
    form.forEach((value, key) => {
      if (typeof value === "string") params.append(key, value);
    });
    return params;
  }
  return null;
};

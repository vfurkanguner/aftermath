/*
 * The Sign in with Apple relay (remote-access spec, amendment 2026-12-10). Apple accepts only an
 * https return URL on a real domain, never `http://localhost:<port>`, and posts its answer
 * cross-site (`form_post`). The owner deploys this Worker on a domain of their own; it bounces the
 * browser between Apple and the Mac's loopback listener:
 *
 * - `GET /apple/start?port=<n>&to=<Apple authorize URL>`: remembers the port in a `__Host-` cookie
 *   (Secure, HttpOnly, `SameSite=None`, 10 min) and redirects to Apple. `to` must be Apple's
 *   authorize endpoint; `port` 1024–65535.
 * - `POST /apple/callback`: Apple's form (`code`, `state`, `user`, `error`) goes on to
 *   `http://localhost:<port>/api/auth/oauth2/callback/apple` as a GET (303), and the cookie is
 *   cleared.
 *
 * It holds no secret and stores nothing: a `code` is useless without the client-secret JWT only the
 * Mac can mint. Pure (Web `Request`/`Response` only) so it runs in a Worker and in unit tests.
 */

export const START_PATH = "/apple/start";
export const CALLBACK_PATH = "/apple/callback";
export const APPLE_AUTHORIZE = "https://appleid.apple.com/auth/authorize";
export const PORT_COOKIE = "__Host-aftermath_port";
const COOKIE_TTL_S = 600;
const PORT_MIN = 1024;
const PORT_MAX = 65535;
const LOCAL_CALLBACK = "/api/auth/oauth2/callback/apple";
const FORWARDED_FIELDS = ["code", "state", "user", "error", "error_description"] as const;
const FIELD_MAX = 8192;

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const text = (status: number, body: string): Response =>
  new Response(body, { status, headers: { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" } });

const portOf = (raw: string | null | undefined): number | undefined => {
  if (raw === null || raw === undefined || !/^[1-9][0-9]{3,4}$/.test(raw)) return undefined;
  const port = Number(raw);
  return port >= PORT_MIN && port <= PORT_MAX ? port : undefined;
};

const cookieValue = (header: string | null, name: string): string | undefined => {
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
};

const start = (url: URL): Response => {
  const port = portOf(url.searchParams.get("port"));
  const to = url.searchParams.get("to") ?? "";
  let target: URL | undefined;
  try {
    target = new URL(to);
  } catch {
    target = undefined;
  }
  if (port === undefined || target === undefined || `${target.origin}${target.pathname}` !== APPLE_AUTHORIZE) {
    return text(400, "Not a Sign in with Apple start.");
  }
  const headers = new Headers(SECURITY_HEADERS);
  headers.set("location", target.toString());
  headers.append("set-cookie", `${PORT_COOKIE}=${port}; Path=/; Max-Age=${COOKIE_TTL_S}; Secure; HttpOnly; SameSite=None`);
  return new Response(null, { status: 302, headers });
};

const callback = async (request: Request): Promise<Response> => {
  const port = portOf(cookieValue(request.headers.get("cookie"), PORT_COOKIE));
  if (port === undefined) return text(400, "This sign-in didn't start here, or took too long. Start again from Aftermath.");
  const form = await request.formData().catch(() => null);
  if (form === null) return text(400, "Not a Sign in with Apple answer.");
  const target = new URL(`http://localhost:${port}${LOCAL_CALLBACK}`);
  for (const field of FORWARDED_FIELDS) {
    const value = form.get(field);
    if (typeof value === "string" && value !== "" && value.length <= FIELD_MAX) target.searchParams.set(field, value);
  }
  const headers = new Headers(SECURITY_HEADERS);
  headers.set("location", target.toString());
  headers.append("set-cookie", `${PORT_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=None`);
  return new Response(null, { status: 303, headers });
};

export const handle = async (request: Request): Promise<Response> => {
  const url = new URL(request.url);
  if (url.pathname === START_PATH && request.method === "GET") return start(url);
  if (url.pathname === CALLBACK_PATH && request.method === "POST") return callback(request);
  return text(404, "Not found.");
};

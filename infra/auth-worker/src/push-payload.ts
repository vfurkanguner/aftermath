/*
 * The one payload shape `/push/send` relays (AFT-552), kept in a module with no imports so the e2e
 * fake issuer and the server's tests can check against it without loading the Worker's routes.
 */

/**
 * What Apple shows before the phone opens the envelope (contracts `PUSH_COPY.placeholderTitle`,
 * `placeholderBody`, `answered`; `PUSH_CATEGORY`): the only alert the Worker relays, so a push it
 * signs never carries words of the sender's (a token is no secret: every paired Mac holds it).
 */
export const PLACEHOLDER_TITLE = "Aftermath";
export const PLACEHOLDER_BODIES: readonly string[] = ["New activity", "Answered"];
export const PUSH_CATEGORIES: readonly string[] = ["APPROVAL", "TURN"];
const THREAD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ENVELOPE = /^[A-Za-z0-9+/_=-]{1,4000}$/;

/** `{ aps: { alert: placeholder, mutable-content: 1, category, thread-id?, interruption-level? }, e: <sealed> }` and nothing else. */
export const contentFree = (payload: string): boolean => {
  let body: unknown;
  try {
    body = JSON.parse(payload);
  } catch {
    return false;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const { aps, e, ...rest } = body as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof e !== "string" || !ENVELOPE.test(e)) return false;
  if (typeof aps !== "object" || aps === null || Array.isArray(aps)) return false;
  const { alert, "mutable-content": mutable, category, "thread-id": threadId, "interruption-level": level, ...apsRest } = aps as Record<string, unknown>;
  if (Object.keys(apsRest).length > 0 || mutable !== 1) return false;
  if (typeof category !== "string" || !PUSH_CATEGORIES.includes(category)) return false;
  if (threadId !== undefined && (typeof threadId !== "string" || !THREAD_ID.test(threadId))) return false;
  if (level !== undefined && level !== "time-sensitive") return false;
  if (typeof alert !== "object" || alert === null || Array.isArray(alert)) return false;
  const { title, body: text, ...alertRest } = alert as Record<string, unknown>;
  return Object.keys(alertRest).length === 0 && title === PLACEHOLDER_TITLE && typeof text === "string" && PLACEHOLDER_BODIES.includes(text);
};

const seconds = (v: unknown): boolean => typeof v === "number" && Number.isInteger(v) && v > 0;
const HOST_ID = /^[A-Za-z0-9_-]{8,128}$/;
/** The Live Activity's type on the phone (contracts `LIVE_ATTRIBUTES_TYPE`). */
export const LIVE_ATTRIBUTES_TYPE = "ThreadsAttributes";

/**
 * A Live Activity's payload: its content is one sealed envelope and nothing else, so neither Apple nor
 * the Worker reads it. One that starts also names the host, and carries the same placeholder alert.
 */
export const liveContentFree = (payload: string): boolean => {
  const only = (v: unknown, ...known: string[]): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).every((k) => known.includes(k));
  let body: unknown;
  try {
    body = JSON.parse(payload);
  } catch {
    return false;
  }
  if (!only(body, "aps")) return false;
  const aps = body.aps;
  const start = ["attributes-type", "attributes", "input-push-token", "alert"];
  if (!only(aps, "timestamp", "event", "content-state", "stale-date", "dismissal-date", ...start)) return false;
  if (!seconds(aps.timestamp) || (aps["stale-date"] !== undefined && !seconds(aps["stale-date"])) || (aps["dismissal-date"] !== undefined && !seconds(aps["dismissal-date"]))) return false;
  const state = aps["content-state"];
  if (!only(state, "e") || typeof state.e !== "string" || !ENVELOPE.test(state.e)) return false;
  if (aps.event === "update" || aps.event === "end") return start.every((k) => aps[k] === undefined);
  if (aps.event !== "start" || aps["attributes-type"] !== LIVE_ATTRIBUTES_TYPE || aps["input-push-token"] !== 1) return false;
  const { attributes, alert } = aps;
  if (!only(attributes, "hostId") || typeof attributes.hostId !== "string" || !HOST_ID.test(attributes.hostId)) return false;
  return only(alert, "title", "body") && alert.title === PLACEHOLDER_TITLE && typeof alert.body === "string" && PLACEHOLDER_BODIES.includes(alert.body);
};

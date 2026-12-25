import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  GUEST_HELD_MAX,
  GUEST_LINK_DEFAULT_HOURS,
  GUEST_LINK_MAX_HOURS,
  GUEST_MESSAGE_MAX_CHARS,
  GUEST_PATH_PREFIX,
  type GuestChat,
  type GuestChatLine,
  type GuestLink,
  type GuestUnreachable,
  type HeldGuestMessage,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Cloud 4c, guest links: the store and the rules (`db/guest-links.ts` holds the tables). The rules
 * are pure (`linkAlive`, `claimDecision`, `clampHours`, `guestLines`) so the unit tests pin them
 * without a clock or a database.
 */

const HOUR_MS = 60 * 60 * 1000;
const SECRET_BYTES = 32;

export const newSecret = (): string => randomBytes(SECRET_BYTES).toString("base64url");
export const hashSecret = (secret: string): string => createHash("sha256").update(secret, "utf8").digest("hex");

/** The owner's pick, in hours: the default when absent or not a positive number, at most the max. */
export const clampHours = (hours: number | undefined): number => {
  if (hours === undefined || !Number.isFinite(hours) || hours <= 0) return GUEST_LINK_DEFAULT_HOURS;
  return Math.min(hours, GUEST_LINK_MAX_HOURS);
};

export interface GuestLinkRow {
  readonly id: string;
  readonly thread_id: string;
  readonly token_hash: string;
  readonly browser_hash: string | null;
  readonly created_at: number;
  readonly expires_at: number;
  readonly revoked_at: number | null;
}

/** A link a guest may still use: not revoked, not expired. */
export const linkAlive = (row: GuestLinkRow, now: number): boolean => row.revoked_at === null && now < row.expires_at;

/**
 * What a browser opening a link gets: `missing` (no such link), `ended` (expired or revoked),
 * `bind` (the first browser: it is bound now), `same-browser` (the bound browser again),
 * `other-browser` (a second browser: refused).
 */
export type ClaimDecision = "missing" | "ended" | "bind" | "same-browser" | "other-browser";
export const claimDecision = (row: GuestLinkRow | undefined, now: number, browserSecret: string | undefined): ClaimDecision => {
  if (row === undefined) return "missing";
  if (!linkAlive(row, now)) return "ended";
  if (row.browser_hash === null) return "bind";
  return browserSecret !== undefined && hashSecret(browserSecret) === row.browser_hash ? "same-browser" : "other-browser";
};

/** A bound browser's call is admitted only while its link is alive and still bound to it. */
export const guestAdmits = (row: GuestLinkRow | undefined, now: number, browserSecret: string): boolean =>
  claimDecision(row, now, browserSecret) === "same-browser";

export const toGuestLink = (row: GuestLinkRow): GuestLink => ({
  id: row.id,
  threadId: row.thread_id,
  createdAt: Number(row.created_at),
  expiresAt: Number(row.expires_at),
  revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
  bound: row.browser_hash !== null,
});

export interface MessageRow {
  readonly type: string;
  readonly body: string;
  readonly turn_id: string;
}

/**
 * The chat as a guest sees it: the people's messages and the agent's main text, nothing else (no
 * tool calls or results, reasoning, approvals, attachments, subagents' text, usage or notices). What the
 * agent said before and after a step are parts of one line, a paragraph apart.
 */
export const guestLines = (rows: ReadonlyArray<MessageRow>): ReadonlyArray<GuestChatLine> => {
  const lines: GuestChatLine[] = [];
  let lastTurn: string | null = null;
  let lastPart: unknown;
  for (const row of rows) {
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(row.body) as Record<string, unknown>;
    } catch {
      continue;
    }
    const text = typeof body.text === "string" ? body.text : "";
    if (row.type === "user-message") {
      lines.push({ role: "user", text });
      lastTurn = null;
    } else if (row.type === "text-delta" && body.parentToolCallId === undefined && text !== "") {
      const last = lines[lines.length - 1];
      if (last !== undefined && last.role === "assistant" && lastTurn === row.turn_id) {
        lines[lines.length - 1] = { role: "assistant", text: last.text + (body.partId === lastPart ? "" : "\n\n") + text };
      } else {
        lines.push({ role: "assistant", text });
      }
      lastTurn = row.turn_id;
      lastPart = body.partId;
    }
  }
  return lines;
};

export type ProposeProblem = "empty" | "too-long" | "too-many" | null;
export const proposeProblem = (text: string, heldCount: number): ProposeProblem => {
  if (text.trim() === "") return "empty";
  if (text.length > GUEST_MESSAGE_MAX_CHARS) return "too-long";
  if (heldCount >= GUEST_HELD_MAX) return "too-many";
  return null;
};

const LOOPBACK_HOST = /^(127\.|localhost$|::1$|\[::1\]$|0\.0\.0\.0$)/i;

/**
 * The guest link's URLs, from the routes (`address:port`) another device reaches this host on:
 * `http://<address>:<port>/guest/<token>`, loopback and unspecified addresses left out (they would
 * send the guest's browser to its own machine). Empty: no route a guest can reach.
 */
export const guestLinkUrls = (routes: ReadonlyArray<string>, token: string): ReadonlyArray<string> => {
  const urls: string[] = [];
  for (const route of routes) {
    const at = route.lastIndexOf(":");
    if (at <= 0) continue;
    const address = route.slice(0, at);
    const port = route.slice(at + 1);
    if (!/^\d{1,5}$/.test(port) || LOOPBACK_HOST.test(address)) continue;
    const host = address.includes(":") && !address.startsWith("[") ? `[${address}]` : address;
    urls.push(`http://${host}:${port}${GUEST_PATH_PREFIX}/${token}`);
  }
  return [...new Set(urls)];
};

/** Where a guest's browser reaches this host (`address:port` routes), or why nowhere. */
export interface GuestReach {
  readonly routes: ReadonlyArray<string>;
  readonly unreachable: GuestUnreachable | null;
}

/**
 * The routes a guest link names. A direct (cloud/server) host binds its LAN listener on loopback:
 * none. Tailnet routes are left out while "Only my Tailscale devices" is on: the listener's
 * `admit` refuses another person's device at accept, before a byte (a path) is read, and a guest
 * is by definition another person.
 */
export const guestReach = (input: {
  readonly direct: boolean;
  readonly sameUserCheck: boolean;
  readonly lan: ReadonlyArray<string>;
  readonly tailnet: ReadonlyArray<string>;
}): GuestReach => {
  if (input.direct) return { routes: [], unreachable: "host" };
  const routes = [...new Set([...input.lan, ...(input.sameUserCheck ? [] : input.tailnet)])];
  if (routes.length > 0) return { routes, unreachable: null };
  return { routes, unreachable: input.tailnet.length > 0 ? "same-user-only" : "remote-off" };
};

// ---------------------------------------------------------------- the store

const run = (text: string, params: ReadonlyArray<string | number | null> = []) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(text, params));

const rows = <A>(text: string, params: ReadonlyArray<string | number | null> = []) =>
  Effect.map(run(text, params), (r) => r as unknown as ReadonlyArray<A>);

const LINK_COLUMNS = "id, thread_id, token_hash, browser_hash, created_at, expires_at, revoked_at";

export const threadExists = (threadId: string) =>
  Effect.map(rows<{ id: string }>(`SELECT id FROM threads WHERE id = ?`, [threadId]), (r) => r.length > 0);

export const createLink = (threadId: string, hours: number | undefined, now: number) =>
  Effect.gen(function* () {
    const id = randomUUID();
    const token = newSecret();
    const expiresAt = now + clampHours(hours) * HOUR_MS;
    yield* run(`INSERT INTO guest_links (id, thread_id, token_hash, browser_hash, created_at, expires_at, revoked_at) VALUES (?, ?, ?, NULL, ?, ?, NULL)`, [
      id,
      threadId,
      hashSecret(token),
      now,
      expiresAt,
    ]);
    const row: GuestLinkRow = { id, thread_id: threadId, token_hash: hashSecret(token), browser_hash: null, created_at: now, expires_at: expiresAt, revoked_at: null };
    return { link: toGuestLink(row), token };
  });

export const linksOfThread = (threadId: string) =>
  rows<GuestLinkRow>(`SELECT ${LINK_COLUMNS} FROM guest_links WHERE thread_id = ? ORDER BY created_at DESC`, [threadId]);

export const linkById = (id: string) =>
  Effect.map(rows<GuestLinkRow>(`SELECT ${LINK_COLUMNS} FROM guest_links WHERE id = ?`, [id]), (r) => r[0]);

export const linkByToken = (token: string) =>
  Effect.map(rows<GuestLinkRow>(`SELECT ${LINK_COLUMNS} FROM guest_links WHERE token_hash = ?`, [hashSecret(token)]), (r) => r[0]);

/** Binds the link to a browser, only if no browser holds it yet (two first opens: one wins). */
export const bindLink = (id: string, browserSecret: string) =>
  Effect.map(
    rows<{ id: string }>(`UPDATE guest_links SET browser_hash = ? WHERE id = ? AND browser_hash IS NULL RETURNING id`, [hashSecret(browserSecret), id]),
    (r) => r.length > 0,
  );

export const revokeLink = (id: string, now: number) =>
  Effect.map(rows<{ id: string }>(`UPDATE guest_links SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? RETURNING id`, [now, id]), (r) => r.length > 0);

interface HeldRow {
  readonly id: string;
  readonly link_id: string;
  readonly thread_id: string;
  readonly text: string;
  readonly created_at: number;
  readonly state: "held" | "sent" | "dismissed";
}
const toHeld = (r: HeldRow): HeldGuestMessage => ({
  id: r.id,
  linkId: r.link_id,
  threadId: r.thread_id,
  text: r.text,
  createdAt: Number(r.created_at),
  state: r.state,
});
const HELD_COLUMNS = "id, link_id, thread_id, text, created_at, state";

export const heldOfThread = (threadId: string) =>
  Effect.map(rows<HeldRow>(`SELECT ${HELD_COLUMNS} FROM guest_messages WHERE thread_id = ? AND state = 'held' ORDER BY created_at`, [threadId]), (r) =>
    r.map(toHeld),
  );

export const heldOfLink = (linkId: string) =>
  Effect.map(rows<HeldRow>(`SELECT ${HELD_COLUMNS} FROM guest_messages WHERE link_id = ? AND state = 'held' ORDER BY created_at`, [linkId]), (r) =>
    r.map(toHeld),
  );

export const insertHeld = (linkId: string, threadId: string, text: string, now: number) =>
  Effect.gen(function* () {
    const id = randomUUID();
    yield* run(`INSERT INTO guest_messages (id, link_id, thread_id, text, created_at, state) VALUES (?, ?, ?, ?, ?, 'held')`, [id, linkId, threadId, text, now]);
    return toHeld({ id, link_id: linkId, thread_id: threadId, text, created_at: now, state: "held" });
  });

/** Moves a held message to `sent` or `dismissed`; undefined when it is not held (missing, or already decided). */
export const decideHeld = (id: string, state: "sent" | "dismissed") =>
  Effect.map(
    rows<HeldRow>(`UPDATE guest_messages SET state = ? WHERE id = ? AND state = 'held' RETURNING ${HELD_COLUMNS}`, [state, id]),
    (r) => (r[0] === undefined ? undefined : toHeld(r[0])),
  );

/** Puts a message back to `held` (its send failed). */
export const undecideHeld = (id: string) => run(`UPDATE guest_messages SET state = 'held' WHERE id = ?`, [id]);

export const readGuestChat = (link: GuestLinkRow) =>
  Effect.gen(function* () {
    const title = yield* Effect.map(rows<{ title: string }>(`SELECT title FROM threads WHERE id = ?`, [link.thread_id]), (r) => r[0]?.title);
    if (title === undefined) return undefined;
    const messages = yield* rows<MessageRow>(
      `SELECT type, body, turn_id FROM messages WHERE thread_id = ? AND type IN ('user-message', 'text-delta') ORDER BY seq`,
      [link.thread_id],
    );
    const waiting = yield* heldOfLink(link.id);
    const chat: GuestChat = {
      title,
      lines: guestLines(messages),
      waiting: waiting.map((m) => ({ id: m.id, text: m.text })),
      expiresAt: Number(link.expires_at),
    };
    return chat;
  });

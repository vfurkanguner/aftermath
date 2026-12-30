import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  OUTSIDE_KINDS,
  OUTSIDE_PERMISSION_DEFAULT,
  OUTSIDE_SIGN_IN_DAYS,
  type OutsideActivity,
  type OutsideAgent,
  type OutsideKind,
  outsideKindOf,
  outsideNameOf,
  type OutsidePermission,
  type OutsideRequest,
  type OutsideTurn,
} from "@aftermath/contracts";

/*
 * Which outside agents the owner let in, and those that wait: the OAuth side of the sign-in without
 * its HTTP (`endpoint.ts`). A sign-in is a code with PKCE whose way back is on this Mac; its token
 * is kept as a hash only, and a new sign-in of the same agent takes the old one's place.
 */

export interface StoredAgent extends Omit<OutsideAgent, "signedOut"> {
  readonly tokenHash: string;
}
export interface OutsideStore {
  readonly agents: ReadonlyArray<StoredAgent>;
  readonly turns: ReadonlyArray<OutsideTurn>;
  /** The port it first opened: agents keep the address they were given. */
  readonly port: number | null;
}
export const OUTSIDE_STORE_EMPTY: OutsideStore = { agents: [], turns: [], port: null };

const DAY_MS = 86_400_000;
const REQUEST_MS = 10 * 60_000;
const CODE_MS = 60_000;
export const REQUESTS_MAX = 5;
const LATELY_MAX = 20;
const TURNS_MAX = 400;

const hash = (s: string): string => createHash("sha256").update(s).digest("hex");
const s256 = (verifier: string): string => createHash("sha256").update(verifier).digest("base64url");

/** Where a sign-in may go back to: this Mac's loopback, or an app's own scheme; never a web page. */
export const redirectAllowed = (uri: string): boolean => {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.protocol === "http:") return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  return /^[a-z][a-z0-9+.-]{2,}:$/.test(url.protocol) && uri.startsWith(`${url.protocol}//`) && !["https:", "file:", "javascript:", "data:", "blob:", "ftp:", "ws:", "wss:"].includes(url.protocol);
};

/** A client registers with what it is; its id says that again, so nothing has to be kept for it. */
export const clientIdOf = (c: { readonly name: string; readonly redirects: ReadonlyArray<string> }): string =>
  Buffer.from(JSON.stringify([c.name.slice(0, 80), ...c.redirects])).toString("base64url");
export const clientOf = (id: string): { readonly name: string; readonly redirects: ReadonlyArray<string> } | null => {
  try {
    const v: unknown = JSON.parse(Buffer.from(id, "base64url").toString("utf8"));
    if (!Array.isArray(v) || v.length < 2 || !v.every((s): s is string => typeof s === "string")) return null;
    const [name, ...redirects] = v as [string, ...string[]];
    return redirects.every(redirectAllowed) ? { name, redirects } : null;
  } catch {
    return null;
  }
};

/** A loopback address may come back on another port (RFC 8252 §7.3). */
const sameRedirect = (given: string, registered: string): boolean => {
  if (given === registered) return true;
  const [a, b] = [new URL(given), new URL(registered)];
  return a.protocol === "http:" && b.protocol === "http:" && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
};

interface Waiting extends OutsideRequest {
  readonly client: string;
  readonly redirect: string;
  readonly challenge: string;
  readonly state: string | null;
  readonly until: number;
  /** Where the agent goes on, once the owner answered. */
  readonly next: string | null;
}
interface Code {
  readonly client: string;
  readonly redirect: string;
  readonly challenge: string;
  readonly until: number;
  readonly agent: Pick<OutsideAgent, "name" | "kind" | "permission" | "projectIds">;
}

const activity = (v: unknown): v is OutsideActivity => {
  const a = v as Partial<OutsideActivity> | null;
  return typeof a === "object" && a !== null && typeof a.at === "number" && typeof a.about === "string" && typeof a.count === "number" && ["thread", "message", "card", "refused"].includes(a.kind as string);
};
/** What was stored, without anything damaged. */
export const readStore = (raw: string | undefined): OutsideStore => {
  try {
    const v = JSON.parse(raw ?? "{}") as Partial<OutsideStore>;
    const agents = (Array.isArray(v.agents) ? v.agents : []).filter(
      (a: Partial<StoredAgent>) =>
        typeof a.id === "string" && typeof a.name === "string" && typeof a.tokenHash === "string" && OUTSIDE_KINDS.includes(a.kind as OutsideKind) &&
        ["look", "ask", "own"].includes(a.permission as string) && (a.projectIds === null || Array.isArray(a.projectIds)) && typeof a.connectedAt === "number" && typeof a.lastUsedAt === "number",
    );
    return {
      agents: agents.map((a) => ({ ...a, lately: (Array.isArray(a.lately) ? a.lately : []).filter(activity) })),
      turns: (Array.isArray(v.turns) ? v.turns : []).filter((t) => typeof t?.turnId === "string" && typeof t.threadId === "string" && typeof t.name === "string"),
      port: typeof v.port === "number" ? v.port : null,
    };
  } catch {
    return OUTSIDE_STORE_EMPTY;
  }
};

export type AuthorizeResult = { readonly ok: true; readonly id: string; readonly name: string } | { readonly ok: false; readonly error: string };

export class OutsideRegistry {
  private waiting = new Map<string, Waiting>();
  private codes = new Map<string, Code>();

  constructor(
    private store: OutsideStore,
    private readonly now: () => number,
    /** Told after every change; `saved` false: nothing of the store changed. */
    private readonly changed: (store: OutsideStore, saved: boolean) => void,
  ) {}

  private put(store: Partial<OutsideStore>): void {
    this.store = { ...this.store, ...store };
    this.changed(this.store, true);
  }
  private expired(a: StoredAgent): boolean {
    return a.lastUsedAt + OUTSIDE_SIGN_IN_DAYS * DAY_MS < this.now();
  }
  private sweep(): void {
    for (const [id, w] of this.waiting) if (w.until < this.now()) this.waiting.delete(id);
    for (const [id, c] of this.codes) if (c.until < this.now()) this.codes.delete(id);
  }

  get port(): number | null {
    return this.store.port;
  }
  /** Kept from the first time: another program on it later moves the listener only until it is free again. */
  keepPort(port: number): void {
    if (this.store.port === null) this.put({ port });
  }
  agents(): ReadonlyArray<OutsideAgent> {
    return this.store.agents.map(({ tokenHash: _, ...a }) => ({ ...a, signedOut: this.expired({ ...a, tokenHash: _ }) })).toSorted((a, b) => b.lastUsedAt - a.lastUsedAt);
  }
  requests(): ReadonlyArray<OutsideRequest> {
    this.sweep();
    return [...this.waiting.values()].flatMap(({ id, name, kind, permission, projectIds, next }) => (next === null ? [{ id, name, kind, permission, projectIds }] : []));
  }
  turns(): ReadonlyArray<OutsideTurn> {
    return this.store.turns;
  }

  // ---------------------------------------------------------------- the sign-in

  authorize(q: URLSearchParams): AuthorizeResult {
    this.sweep();
    const client = q.get("client_id") ?? "";
    const known = clientOf(client);
    const redirect = q.get("redirect_uri") ?? "";
    if (known === null || !redirectAllowed(redirect) || !known.redirects.some((r) => sameRedirect(redirect, r))) return { ok: false, error: "This agent is not registered. Start the connection again from it." };
    const challenge = q.get("code_challenge") ?? "";
    if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return { ok: false, error: "This agent asked for a sign-in Aftermath does not support." };
    const [name, kind] = [outsideNameOf(known.name), outsideKindOf(known.name)];
    // The same agent asking again: the one before it is gone.
    for (const [id, w] of this.waiting) if (w.name === name && w.kind === kind) this.waiting.delete(id);
    if (this.waiting.size >= REQUESTS_MAX) return { ok: false, error: "Too many agents are waiting. Answer them in Aftermath first." };
    const before = this.store.agents.find((a) => a.name === name && a.kind === kind);
    const id = randomBytes(24).toString("base64url");
    this.waiting.set(id, {
      id, name, kind,
      permission: before?.permission ?? OUTSIDE_PERMISSION_DEFAULT,
      projectIds: before?.projectIds ?? null,
      client, redirect, challenge, state: q.get("state"), until: this.now() + REQUEST_MS, next: null,
    });
    this.changed(this.store, false);
    return { ok: true, id, name };
  }

  /** Where a waiting agent goes on: null while the owner has not answered, undefined when nothing waits by that id. */
  next(id: string): string | null | undefined {
    this.sweep();
    return this.waiting.get(id)?.next;
  }

  answer(id: string, a: { readonly allow: boolean; readonly permission: OutsidePermission; readonly projectIds: ReadonlyArray<string> | null }): boolean {
    this.sweep();
    const w = this.waiting.get(id);
    if (w === undefined || w.next !== null) return false;
    const to = new URL(w.redirect);
    if (w.state !== null) to.searchParams.set("state", w.state);
    if (a.allow) {
      const code = randomBytes(32).toString("base64url");
      this.codes.set(code, { client: w.client, redirect: w.redirect, challenge: w.challenge, until: this.now() + CODE_MS, agent: { name: w.name, kind: w.kind, permission: a.permission, projectIds: a.projectIds } });
      to.searchParams.set("code", code);
    } else {
      to.searchParams.set("error", "access_denied");
      to.searchParams.set("error_description", "The owner did not allow it");
    }
    // Long enough for the page that waits to ask once more.
    this.waiting.set(id, { ...w, next: to.toString(), until: this.now() + CODE_MS });
    this.changed(this.store, false);
    return true;
  }

  /** A code for a token, once. */
  exchange(form: URLSearchParams): string | null {
    this.sweep();
    const given = form.get("code") ?? "";
    const code = this.codes.get(given);
    if (code === undefined) return null;
    this.codes.delete(given);
    if (form.get("grant_type") !== "authorization_code" || form.get("client_id") !== code.client || form.get("redirect_uri") !== code.redirect || s256(form.get("code_verifier") ?? "") !== code.challenge) return null;
    const token = `afm_${randomBytes(32).toString("base64url")}`;
    const before = this.store.agents.find((a) => a.name === code.agent.name && a.kind === code.agent.kind);
    const at = this.now();
    this.put({
      agents: [
        ...this.store.agents.filter((a) => a !== before),
        { ...code.agent, id: before?.id ?? randomUUID(), connectedAt: at, lastUsedAt: at, lately: before?.lately ?? [], tokenHash: hash(token) },
      ],
    });
    return token;
  }

  /** Whose token it is; null for an unknown or ended one. */
  byToken(token: string): OutsideAgent | null {
    const wanted = hash(token);
    const found = this.store.agents.find((a) => a.tokenHash === wanted);
    if (found === undefined || this.expired(found)) return null;
    // Written once a minute at most: an agent that waits for an answer calls often.
    if (this.now() - found.lastUsedAt > 60_000) this.edit(found.id, { lastUsedAt: this.now() });
    const { tokenHash: _, ...agent } = found;
    return { ...agent, signedOut: false };
  }

  private edit(id: string, change: Partial<StoredAgent>): boolean {
    if (!this.store.agents.some((a) => a.id === id)) return false;
    this.put({ agents: this.store.agents.map((a) => (a.id === id ? { ...a, ...change } : a)) });
    return true;
  }
  update(id: string, permission: OutsidePermission, projectIds: ReadonlyArray<string> | null): boolean {
    return this.edit(id, { permission, projectIds });
  }
  disconnect(id: string): boolean {
    if (!this.store.agents.some((a) => a.id === id)) return false;
    this.put({ agents: this.store.agents.filter((a) => a.id !== id) });
    return true;
  }
  /** Everyone who waits is turned away (the switch went off). */
  clear(): void {
    this.waiting.clear();
    this.codes.clear();
    this.changed(this.store, false);
  }

  // ---------------------------------------------------------------- what they did

  did(id: string, what: Pick<OutsideActivity, "kind" | "about" | "threadId">): void {
    const agent = this.store.agents.find((a) => a.id === id);
    if (agent === undefined) return;
    const at = this.now();
    const [last, ...older] = agent.lately;
    // Cards added one after another are one line.
    const joined = what.kind === "card" && last?.kind === "card" && last.about === what.about && at - last.at < DAY_MS / 24;
    this.edit(id, { lately: joined ? [{ ...last, at, count: last.count + 1 }, ...older] : [{ ...what, at, count: 1 }, ...agent.lately].slice(0, LATELY_MAX) });
  }
  sent(agent: Pick<OutsideAgent, "name" | "kind">, threadId: string, turnId: string): void {
    this.put({ turns: [...this.store.turns, { threadId, turnId, name: agent.name, kind: agent.kind, answered: false }].slice(-TURNS_MAX) });
  }
  answered(turnId: string): void {
    if (this.store.turns.some((t) => t.turnId === turnId && !t.answered)) this.put({ turns: this.store.turns.map((t) => (t.turnId === turnId ? { ...t, answered: true } : t)) });
  }
  /** The agent whose messages opened a thread's turn. */
  senderOf(turnId: string): OutsideAgent | undefined {
    const turn = this.store.turns.find((t) => t.turnId === turnId);
    return turn === undefined ? undefined : this.agents().find((a) => a.name === turn.name && a.kind === turn.kind);
  }
}

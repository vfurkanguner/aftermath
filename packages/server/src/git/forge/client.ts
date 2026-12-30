import { firstLine, ForgeError, type Json, list, obj, str } from "./types.js";

/* The one way a token leaves this machine: to its own server, over https, in a header. */

const TIMEOUT_MS = 20_000;
const MAX_BYTES = 8 * 1024 * 1024;

export interface Ask {
  readonly method?: "GET" | "POST" | "PUT" | "DELETE";
  readonly query?: Readonly<Record<string, string | number | undefined>>;
  readonly body?: unknown;
  readonly timeoutMs?: number;
  /** Statuses that are an answer too. */
  readonly accept?: ReadonlyArray<number>;
  /** An act: a refusal is told in the server's words, also when it is about rights. */
  readonly act?: boolean;
}
export interface Answer {
  readonly status: number;
  readonly text: string;
  /** Only its first part was read. */
  readonly cut: boolean;
}
/** `path` is under the service's API root and already encoded. */
export type Client = (path: string, ask?: Ask) => Promise<Answer>;

export const withQuery = (path: string, query: Ask["query"]): string => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) q.set(k, String(v));
  return q.size === 0 ? path : `${path}?${q.toString()}`;
};

/** A service's own words in a failed answer (GitLab, Gitea, Bitbucket); "" when it has none (pure). */
export const saidIn = (text: string): string => {
  let j: Json;
  try {
    j = obj(JSON.parse(text));
  } catch {
    return "";
  }
  const flat = (v: unknown): string => (typeof v === "string" ? v : Array.isArray(v) ? v.map(flat).filter((s) => s !== "").join(", ") : Object.values(obj(v)).map(flat).filter((s) => s !== "").join(", "));
  const error = obj(j.error);
  return firstLine(str(error.message) || flat(j.message) || str(j.error) || str(list(j.errors)[0]?.message));
};

/** Whether an answer is one; throws why not. */
export const checked = (name: string, a: Answer, ask: Ask): Answer => {
  if ((a.status >= 200 && a.status < 300) || ask.accept?.includes(a.status) === true) return a;
  const said = saidIn(a.text).replace(/^\d{3} [A-Z][a-z]+(?: [A-Z][a-z]+)?(?::| -)? ?/, "").replace(/ \[id: \d+, .*\]$/, "");
  if (a.status === 429) throw new ForgeError("limit", `${name} asks to wait a little: too many requests`);
  if (a.status >= 500) throw new ForgeError("offline", `${name} does not answer right now (${a.status})`);
  if (ask.act === true) throw new ForgeError("refused", said || `${name} refused it (${a.status})`);
  if (a.status === 401) throw new ForgeError("account", `Sign in to ${name} again`);
  if (a.status === 403 || a.status === 404) throw new ForgeError("access", `${name} does not show this to your account`);
  throw new ForgeError("refused", said || `${name} refused it (${a.status})`);
};

const readUpTo = async (res: Response): Promise<{ text: string; cut: boolean }> => {
  if (res.body === null) return { text: "", cut: false };
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { text: Buffer.concat(parts).toString("utf8"), cut: false };
    const room = MAX_BYTES - size;
    parts.push(value.length > room ? value.subarray(0, room) : value);
    size += value.length;
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return { text: Buffer.concat(parts).toString("utf8"), cut: true };
    }
  }
};

/** `root`: the API's root with its last slash. `authorization` goes there only: a redirect elsewhere loses it. */
export const httpClient =
  (name: string, root: string, authorization: string): Client =>
  async (path, ask = {}) => {
    let answer: Answer;
    try {
      // GitLab's GraphQL is beside its REST API, not under it (`glab` knows).
      const at = path === "graphql" ? `${root.replace(/v4\/$/, "")}graphql` : root + withQuery(path, ask.query);
      const res = await fetch(at, {
        method: ask.method ?? "GET",
        headers: {
          Accept: "application/json, text/plain, */*",
          Authorization: authorization,
          "User-Agent": "Aftermath",
          ...(ask.body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(ask.body === undefined ? {} : { body: JSON.stringify(ask.body) }),
        signal: AbortSignal.timeout(ask.timeoutMs ?? TIMEOUT_MS),
      });
      answer = { status: res.status, ...(await readUpTo(res)) };
    } catch {
      // Never the error itself: it can carry the address and its headers.
      throw new ForgeError("offline", `${name} does not answer`);
    }
    return checked(name, answer, ask);
  };

/** An answer's JSON; throws when it is not (a sign-in page, a proxy's words). */
export const jsonOf = (name: string, a: Answer): unknown => {
  try {
    return JSON.parse(a.text) as unknown;
  } catch {
    throw new ForgeError("unreadable", `${name} answered something unreadable`);
  }
};

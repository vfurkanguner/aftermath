import type { CliPairOffer, CliStatus } from "../cli/protocol.js";
import type { RunOptions, RunResult, System } from "../cli/system.js";

/* Test fakes for the CLI: a recorded process runner and a fake loopback server (fetch). */

export interface FakeCall {
  readonly file: string;
  readonly args: ReadonlyArray<string>;
  readonly options?: RunOptions | undefined;
}

export interface FakeServer {
  token: string;
  health: "ready" | "starting" | "down";
  status: CliStatus;
  offer: CliPairOffer;
  readonly requests: Array<{ readonly method: string; readonly url: string; readonly authorization: string | null }>;
}

export const fakeServer = (token: string): FakeServer => ({
  token,
  health: "ready",
  status: { version: "1.2.3", ready: true, port: 4780, direct: null, pairedAccount: null },
  offer: { state: "offer", link: "aftermath://server?h=x&k=y&a=box&c=ABCDEFGH", code: "ABCD-EFGH", expiresAt: new Date(Date.now() + 20 * 60_000).toISOString() },
  requests: [],
});

const respond = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const fakeFetch = (server: FakeServer): typeof fetch =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const authorization = new Headers(init?.headers).get("authorization");
    server.requests.push({ method, url: String(input), authorization });
    if (url.hostname !== "127.0.0.1") throw new Error("not loopback");
    if (server.health === "down") throw new TypeError("fetch failed");
    if (url.pathname === "/healthz") return respond(server.health === "ready" ? 200 : 503, { status: server.health });
    if (authorization !== `Bearer ${server.token}`) return respond(401, {});
    if (url.pathname === "/cli/status" && method === "GET") return respond(200, server.status);
    if (url.pathname === "/cli/pair") return respond(200, method === "POST" ? { ...server.offer, code: "NEWC-ODE2" } : server.offer);
    return respond(404, {});
  }) as typeof fetch;

export interface FakeSystem extends System {
  readonly calls: FakeCall[];
  readonly interactive: FakeCall[];
  readonly stdout: string[];
  readonly stderr: string[];
}

export const fakeSystem = (o: {
  readonly home: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly fetch?: typeof fetch;
  readonly answer?: (file: string, args: ReadonlyArray<string>) => Partial<RunResult> | undefined;
  readonly confirm?: boolean | undefined;
  readonly uid?: number;
}): FakeSystem => {
  const calls: FakeCall[] = [];
  const interactive: FakeCall[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    platform: o.platform ?? "linux",
    env: o.env ?? {},
    home: o.home,
    uid: o.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined),
    run: (file, args, options) => {
      calls.push({ file, args, options });
      const a = o.answer?.(file, args);
      return { status: a?.status === undefined ? 0 : a.status, stdout: a?.stdout ?? "", stderr: a?.stderr ?? "", ...(a?.error === undefined ? {} : { error: a.error }) };
    },
    runInteractive: (file, args) => {
      interactive.push({ file, args });
      return 0;
    },
    fetch: o.fetch ?? ((async () => Promise.reject(new TypeError("fetch failed"))) as typeof fetch),
    out: (t) => void stdout.push(t),
    err: (t) => void stderr.push(t),
    confirm: async () => o.confirm,
    calls,
    interactive,
    stdout,
    stderr,
  };
};

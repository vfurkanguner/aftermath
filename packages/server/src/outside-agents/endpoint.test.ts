import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OutsideAgent } from "@aftermath/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { installCommand, PORT_FILE, typedCommand } from "./command.js";
import { type Endpoint, openEndpoint, outsideHandler } from "./endpoint.js";
import { answerMcp, type McpAnswer } from "./mcp.js";
import { clientIdOf, OUTSIDE_STORE_EMPTY, OutsideRegistry, type OutsideStore, readStore, redirectAllowed } from "./registry.js";
import { makeTerminalSignIn, runTerminal } from "./terminal.js";
import { OUTSIDE_TOOLS, toolsFor } from "./tools.js";

const DAY = 86_400_000;
const BACK = "http://localhost:9999/callback";
const VERIFIER = "v".repeat(50);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

let clock: number;
let store: OutsideStore;
let registry: OutsideRegistry;
let endpoint: Endpoint;
let base: string;
let dir: string;
let calls: Array<{ agent: string; name: string; input: object }>;
let answers: Record<string, McpAnswer[]>;

const answerOf = (agent: OutsideAgent) => async (name: string, input: Readonly<Record<string, unknown>>): Promise<McpAnswer> => {
  calls.push({ agent: agent.name, name, input });
  return answers[name]?.shift() ?? { text: `${name} done` };
};
const open = async (): Promise<void> => {
  const signIn = makeTerminalSignIn(registry);
  const made = await openEndpoint(0, (port) =>
    outsideHandler(registry, port, {
      mcp: (agent, message) => answerMcp(message, { version: "1.2.3", instructions: "", tools: toolsFor(agent), call: answerOf(agent) }),
      terminal: (agent, args, cwd) => runTerminal(args, cwd, answerOf(agent)),
      terminalSignIn: signIn,
    }),
  );
  if (made === null) throw new Error("no port");
  endpoint = made;
  base = `http://127.0.0.1:${made.port}`;
};
beforeEach(async () => {
  clock = Date.UTC(2026, 11, 1);
  store = OUTSIDE_STORE_EMPTY;
  calls = [];
  answers = {};
  dir = realpathSync(mkdtempSync(join(tmpdir(), "outside it's-")));
  registry = new OutsideRegistry(store, () => clock, (next) => void (store = next));
  await open();
});
afterEach(async () => {
  await endpoint.close();
  rmSync(dir, { recursive: true, force: true });
});

const register = async (name: string, redirects: string[] = [BACK]): Promise<Response> =>
  fetch(`${base}/register`, { method: "POST", body: JSON.stringify({ client_name: name, redirect_uris: redirects }) });
const authorize = (client: string, extra: Record<string, string> = {}): Promise<Response> =>
  fetch(`${base}/authorize?${new URLSearchParams({ response_type: "code", client_id: client, redirect_uri: BACK, state: "s1", code_challenge: CHALLENGE, code_challenge_method: "S256", ...extra })}`, { redirect: "manual" });
const token = (client: string, code: string, extra: Record<string, string> = {}): Promise<Response> =>
  fetch(`${base}/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", client_id: client, redirect_uri: BACK, code, code_verifier: VERIFIER, ...extra }) });
const allow = { allow: true, permission: "ask", projectIds: null } as const;
/** The whole sign-in, up to the token. */
const signIn = async (name = "Claude Code", as: { permission: "look" | "ask" | "own" } = { permission: "ask" }): Promise<string> => {
  const { client_id } = (await (await register(name)).json()) as { client_id: string };
  await authorize(client_id);
  const id = registry.requests()[0]!.id;
  registry.answer(id, { ...allow, ...as });
  const code = new URL(registry.next(id)!).searchParams.get("code")!;
  return ((await (await token(client_id, code)).json()) as { access_token: string }).access_token;
};
const mcp = (bearer: string, method: string, params: object = {}): Promise<Response> =>
  fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });

describe("the way in", () => {
  it("tells a client without a token where to sign in, and what the sign-in supports", async () => {
    const res = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    const meta = /resource_metadata="([^"]+)"/.exec(res.headers.get("www-authenticate") ?? "")![1]!;
    const resource = (await (await fetch(meta)).json()) as { resource: string; authorization_servers: string[] };
    expect(resource.resource).toBe(`${base}/mcp`);
    const server = (await (await fetch(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(server).toMatchObject({ authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, code_challenge_methods_supported: ["S256"] });
  });

  it("refuses a web page's request and a name that is not this Mac's", async () => {
    const asked = (headers: Record<string, string>): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port: endpoint.port, path: "/command/sign-in", method: "POST", headers }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
    expect(await asked({ origin: "https://evil.example" })).toBe(403);
    expect(await asked({ origin: "null" })).toBe(403);
    expect(await asked({ host: `evil.example:${endpoint.port}` })).toBe(403);
    expect(registry.requests()).toEqual([]);
    expect(await asked({})).toBe(200);
  });

  it("lets a sign-in go back to this Mac or an app only", async () => {
    for (const good of [BACK, "http://127.0.0.1:1/x", "cursor://anysphere.cursor-retrieval/oauth/callback"]) expect(redirectAllowed(good), good).toBe(true);
    for (const bad of ["https://evil.example/cb", "http://evil.example/cb", "http://localhost.evil.example/", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "nope"]) expect(redirectAllowed(bad), bad).toBe(false);
    expect((await register("X", ["https://evil.example/cb"])).status).toBe(400);
    // An id made by hand does not get around it.
    expect((await authorize(clientIdOf({ name: "X", redirects: ["https://evil.example/cb"] }), { redirect_uri: "https://evil.example/cb" })).status).toBe(400);
    const { client_id } = (await (await register("X")).json()) as { client_id: string };
    expect((await authorize(client_id, { redirect_uri: "http://localhost:9999/other" })).status).toBe(400);
    expect((await authorize(client_id, { code_challenge_method: "plain" })).status).toBe(400);
    expect((await authorize(client_id, { redirect_uri: "http://localhost:1234/callback" })).status).toBe(302);
  });

  it("waits for the owner, then gives one token for one code", async () => {
    const { client_id } = (await (await register("Claude Code (aftermath)")).json()) as { client_id: string };
    const page = await authorize(client_id);
    const id = page.headers.get("location")!.split("#")[1]!;
    const wait = async () => ((await (await fetch(`${base}/authorize/page/wait?id=${id}`)).json()) as { next: string | null }).next;
    expect(await wait()).toBeNull();
    expect(registry.requests()).toMatchObject([{ id, name: "Claude Code", kind: "claude-code", permission: "ask" }]);
    registry.answer(id, allow);
    expect(registry.requests()).toEqual([]);
    const next = new URL((await wait())!);
    expect(next.origin + next.pathname).toBe(BACK);
    expect(next.searchParams.get("state")).toBe("s1");
    const code = next.searchParams.get("code")!;
    expect((await token(client_id, code, { code_verifier: "wrong" })).status).toBe(400);
    // The wrong try used the code up.
    expect((await token(client_id, code)).status).toBe(400);
    expect(store.agents).toEqual([]);
    const bearer = await signIn();
    expect(JSON.stringify(store)).not.toContain(bearer);
    expect((await mcp(bearer, "ping")).status).toBe(200);
  });

  it("sends an agent the owner refused away without a token", async () => {
    const { client_id } = (await (await register("Codex")).json()) as { client_id: string };
    await authorize(client_id);
    const { id } = registry.requests()[0]!;
    registry.answer(id, { ...allow, allow: false });
    expect(new URL(registry.next(id)!).searchParams.get("error")).toBe("access_denied");
    expect(registry.answer(id, allow)).toBe(false);
    expect(registry.agents()).toEqual([]);
  });

  it("shows an unknown name on one line, and forgets who waited too long", async () => {
    const { client_id } = (await (await register(`Nice\n\u202E app ${"x".repeat(90)}`)).json()) as { client_id: string };
    await authorize(client_id);
    const { name, kind } = registry.requests()[0]!;
    expect(kind).toBe("other");
    expect(name).toMatch(/^Nice app x+$/);
    expect(name.length).toBeLessThanOrEqual(40);
    clock += 11 * 60_000;
    expect(registry.requests()).toEqual([]);
  });
});

describe("a connected agent", () => {
  it("keeps what the owner chose when it signs in again, and its old token ends", async () => {
    const first = await signIn();
    registry.update(registry.agents()[0]!.id, "own", ["p1"]);
    const { client_id } = (await (await register("Claude Code")).json()) as { client_id: string };
    await authorize(client_id);
    expect(registry.requests()[0]).toMatchObject({ permission: "own", projectIds: ["p1"] });
    const second = await signIn();
    expect(registry.agents()).toHaveLength(1);
    expect((await mcp(first, "ping")).status).toBe(401);
    expect((await mcp(second, "ping")).status).toBe(200);
  });

  it("signs out after 30 quiet days, not while it is used, and at once when disconnected", async () => {
    const bearer = await signIn();
    clock += 29 * DAY;
    expect((await mcp(bearer, "ping")).status).toBe(200);
    clock += 29 * DAY;
    expect((await mcp(bearer, "ping")).status).toBe(200);
    clock += 31 * DAY;
    expect((await mcp(bearer, "ping")).status).toBe(401);
    expect(registry.agents()[0]!.signedOut).toBe(true);
    const again = await signIn();
    registry.disconnect(registry.agents()[0]!.id);
    expect((await mcp(again, "ping")).status).toBe(401);
  });

  it("speaks MCP: starts, lists its tools, calls one, and says no to the rest", async () => {
    const bearer = await signIn();
    const json = async (method: string, params?: object) => (await (await mcp(bearer, method, params)).json()) as { result?: Record<string, unknown>; error?: { code: number } };
    expect((await json("initialize", { protocolVersion: "2025-06-18" })).result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "aftermath", version: "1.2.3" } });
    expect((await json("initialize", { protocolVersion: "1999-01-01" })).result).toMatchObject({ protocolVersion: "2025-11-25" });
    const told = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    expect(told.status).toBe(202);
    expect(((await json("tools/list")).result!.tools as unknown[]).length).toBe(OUTSIDE_TOOLS.length);
    expect((await json("tools/call", { name: "list_projects" })).result).toEqual({ content: [{ type: "text", text: "list_projects done" }] });
    expect((await json("tools/call", { name: "start_thread", arguments: { project: "x" } })).result).toMatchObject({ isError: true });
    expect((await json("nope")).error!.code).toBe(-32601);
    expect((await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${bearer}` } })).status).toBe(405);
  });

  it("neither shows nor runs a tool that writes when it may only look", async () => {
    const bearer = await signIn("Cursor", { permission: "look" });
    const names = ((await (await mcp(bearer, "tools/list")).json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(names).toEqual(["list_projects", "list_threads", "read_thread", "list_cards", "read_card", "wait_for_answer"]);
    expect(await (await mcp(bearer, "tools/call", { name: "add_card", arguments: { project: "x", title: "y" } })).json()).toHaveProperty("error");
    expect(calls).toEqual([]);
  });

  it("lists cards added one after another as one line", async () => {
    await signIn();
    const { id } = registry.agents()[0]!;
    for (let i = 0; i < 3; i += 1) registry.did(id, { kind: "card", about: "shop", threadId: null });
    registry.did(id, { kind: "thread", about: "Find it", threadId: "t" });
    expect(registry.agents()[0]!.lately.map((a) => [a.kind, a.count])).toEqual([["thread", 1], ["card", 3]]);
    expect(readStore(JSON.stringify(store))).toEqual(store);
    expect(readStore('{"agents":[{"id":1}],"turns":[null],"port":"x"}')).toEqual(OUTSIDE_STORE_EMPTY);
  });
});

it("remembers the port it first had, however often another is taken", () => {
  registry.keepPort(4780);
  registry.keepPort(4781);
  expect([registry.port, store.port]).toEqual([4780, 4780]);
});

it("takes the next port when one is held, on ::1 too", async () => {
  const other = createServer();
  const ipv6 = await new Promise<boolean>((r) => {
    other.once("error", () => r(false));
    other.listen(0, "::1", () => r(true));
  });
  if (!ipv6) return;
  const { port } = other.address() as { port: number };
  const got = await openEndpoint(port, () => async () => undefined);
  expect(got!.port).toBeGreaterThan(port);
  await got!.close();
  other.close();
});

describe("the aftermath command", () => {
  const run = (args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> =>
    new Promise((r) => {
      execFile(join(dir, "bin/aftermath"), args, { cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: dir, ...env } }, (e, out, err) => r({ code: e === null ? 0 : Number(e.code), out, err }));
    });
  beforeEach(() => {
    installCommand(dir);
    writeFileSync(join(dir, PORT_FILE), String(endpoint.port));
  });
  /** The owner says yes as soon as the terminal asks. */
  const allowSoon = (yes = true): (() => void) => {
    const timer = setInterval(() => {
      const waiting = registry.requests()[0];
      if (waiting !== undefined) registry.answer(waiting.id, { ...allow, allow: yes });
    }, 50);
    return () => clearInterval(timer);
  };

  it("signs in by itself, passes odd words on unchanged, waits and prints the answer", async () => {
    answers = {
      start_thread: [{ text: "Started thread t-1 (“x”) in shop." }],
      wait_for_answer: [{ text: "", going: "work" }, { text: "It waits", going: "owner" }, { text: "It took 8 s.\n\nNow one." }],
    };
    const message = `Find "it's" $HOME \`x\` & 100% + a=b\nçok yavaş`;
    const stop = allowSoon();
    const r = await run(["thread", "start", message, "--project", "shop"]);
    stop();
    expect(r).toMatchObject({ code: 0, out: "It took 8 s.\n\nNow one.\n" });
    expect(r.err).toContain("Allow it in Aftermath");
    expect(r.err).toContain("It waits for your yes in Aftermath.");
    expect(calls[0]).toEqual({ agent: "Terminal", name: "start_thread", input: { project: "shop", message } });
    expect(statSync(join(dir, "outside-agents-token")).mode & 0o777).toBe(0o600);
    // Signed in once: the next one asks nobody.
    const card = await run(["card", "add", "Fix", "the", "login"]);
    expect(card).toEqual({ code: 0, out: "add_card done\n", err: "" });
    expect(calls.at(-1)!.input).toEqual({ project: dir, title: "Fix the login" });
  }, 20_000);

  it("connects once and links itself where the terminal looks", async () => {
    mkdirSync(join(dir, ".local/bin"), { recursive: true });
    expect(typedCommand(dir, "/elsewhere")).toMatch(/^'.*bin\/aftermath'$/);
    const stop = allowSoon();
    const r = await run(["connect"], { PATH: `${join(dir, ".local/bin")}:${process.env.PATH}` });
    stop();
    expect(r.out).toContain("From now on you can type: aftermath");
    expect(typedCommand(dir, dir)).toBe("aftermath");
  }, 20_000);

  it("says so when the owner refuses, when it is off, and when a word is wrong", async () => {
    const stop = allowSoon(false);
    expect(await run(["projects"])).toMatchObject({ code: 1, out: "" });
    stop();
    expect(existsSync(join(dir, "outside-agents-token"))).toBe(false);
    rmSync(join(dir, PORT_FILE));
    expect((await run(["projects"])).err).toContain("Turn it on in Settings");
    const call = async () => ({ text: "ran" });
    expect(await runTerminal(["thread", "stop", "x"], "/", call)).toMatch(/^error\n/);
    expect(await runTerminal(["projects", "--bad"], "/", call)).toBe("error\nthere is no --bad");
    expect(await runTerminal([], "/", call)).toContain("aftermath thread start");
    expect(readFileSync(join(dir, "bin/aftermath"), "utf8")).toContain("it'\\''s");
  }, 20_000);
});

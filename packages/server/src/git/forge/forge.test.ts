import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { makeSealer } from "../../auth/sealed.js";
import { dbLayer } from "../../db/client.js";
import { basesOf, makeForgeAccounts } from "./accounts.js";
import * as Bitbucket from "./bitbucket.js";
import { httpClient, saidIn } from "./client.js";
import * as Gitea from "./gitea.js";
import * as Gitlab from "./gitlab.js";
import { glabEnv, parseIncluded } from "./glab.js";
import { apiRoot, forgeOfRemote, placeOf, setForgeLogins } from "./index.js";

let dir = "";
let server: Server | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aftermath-forge-"));
});
afterEach(async () => {
  setForgeLogins([]);
  delete process.env.AFTERMATH_TEST_GLAB_BIN;
  rmSync(dir, { recursive: true, force: true });
  await new Promise<void>((r) => (server === undefined ? r() : server.close(() => r())));
  server = undefined;
});

interface Call {
  readonly method: string;
  readonly url: string;
  readonly auth: string;
  readonly body: string;
}
/** A service answering by "METHOD /path" (its query left out); 404 to the rest. */
const serve = async (answer: (c: Call) => { status?: number; body?: unknown; headers?: Record<string, string> } | undefined) => {
  const calls: Call[] = [];
  const read = async (req: IncomingMessage) => {
    let s = "";
    for await (const part of req) s += String(part);
    return s;
  };
  server = createServer((req, res) => {
    void read(req).then((body) => {
      const call = { method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization ?? "", body };
      calls.push(call);
      const a = answer(call) ?? { status: 404, body: { message: "not found" } };
      res.writeHead(a.status ?? 200, a.headers ?? {}).end(typeof a.body === "string" ? a.body : JSON.stringify(a.body ?? {}));
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return { calls, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
};

describe("where a repository lives", () => {
  it("is read from any form of its address", () => {
    const at = (url: string) => {
      const p = placeOf(url);
      return p === null ? null : `${p.kind} ${p.host} ${p.path}`;
    };
    expect(at("git@gitlab.com:acme/tools/web.git")).toBe("gitlab gitlab.com acme/tools/web");
    expect(at("ssh://git@altssh.gitlab.com:443/acme/web.git")).toBe("gitlab gitlab.com acme/web");
    expect(at("https://ada@bitbucket.org/acme/web.git")).toBe("bitbucket bitbucket.org acme/web");
    expect(at("https://codeberg.org/acme/web")).toBe("gitea codeberg.org acme/web");
  });

  it("is GitHub's or nobody's otherwise", () => {
    for (const url of ["git@github.com:acme/web.git", "https://git.acme.io/acme/web", "https://gitlab.com/web", "https://bitbucket.org/a/b/c", "https://gitlab.com/acme/../x", "/srv/web.git", ""]) expect(placeOf(url), url).toBeNull();
  });

  it("is known by a connected account, under its folder too", () => {
    setForgeLogins([{ kind: "gitea", host: "git.acme.io", name: "Forgejo", base: "https://git.acme.io/code", authorization: "token x" }]);
    expect(placeOf("https://git.acme.io/code/acme/web.git")).toEqual({ kind: "gitea", host: "git.acme.io", path: "acme/web" });
    expect(placeOf("git@git.acme.io:acme/web.git")).toEqual({ kind: "gitea", host: "git.acme.io", path: "acme/web" });
  });

  it("asks for an account when there is none", async () => {
    const forge = await forgeOfRemote("git@bitbucket.org:acme/web.git");
    await expect(forge!.pulls("open", false)).rejects.toMatchObject({ why: "account", place: { kind: "bitbucket", host: "bitbucket.org", name: "Bitbucket" } });
  });
});

describe("the address typed for an account", () => {
  it("is the service's own", () => {
    expect(basesOf("gitlab", "")).toEqual(["https://gitlab.com"]);
    expect(basesOf("gitlab", "gitlab.acme.io/")).toEqual(["https://gitlab.acme.io"]);
    expect(basesOf("gitea", "https://acme.io/git/")).toEqual(["https://acme.io/git", "https://acme.io"]);
    expect(basesOf("gitea", "http://192.168.1.4:3000")).toEqual(["http://192.168.1.4:3000"]);
  });

  it("never sends a token in the clear, to GitHub or to somebody else's Bitbucket", () => {
    expect(basesOf("gitea", "http://git.acme.io")).toEqual([]);
    expect(basesOf("gitlab", "https://github.com")).toEqual([]);
    expect(basesOf("gitlab", "https://ada:pw@gitlab.com")).toEqual([]);
    expect(basesOf("gitlab", "file:///etc/passwd")).toEqual([]);
    expect(basesOf("bitbucket", "https://bitbucket.acme.io")).toEqual([]);
  });
});

describe("the client", () => {
  it("keeps the token at its own address", async () => {
    const other = createServer((req, res) => res.end(JSON.stringify({ auth: req.headers.authorization ?? null })));
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
    const elsewhere = `http://127.0.0.1:${(other.address() as AddressInfo).port}/`;
    const { base } = await serve(() => ({ status: 302, headers: { location: elsewhere } }));
    const got = await httpClient("Gitea", `${base}/api/v1/`, "token secret")("user");
    other.close();
    expect(JSON.parse(got.text)).toEqual({ auth: null });
  });

  it("asks GitLab's GraphQL beside its REST API", async () => {
    const { base, calls } = await serve(() => ({ body: {} }));
    const client = httpClient("GitLab", apiRoot("gitlab", base), "Bearer t");
    await client("graphql", { method: "POST", body: {} });
    await client("user", { query: { a: "x y", b: undefined } });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["POST /api/graphql", "GET /api/v4/user?a=x+y"]);
  });

  it("says why not in the service's words, never with the address", async () => {
    expect(saidIn('{"message":{"title":["is too long"]}}')).toBe("is too long");
    expect(saidIn('{"error":{"message":"Invalid page"}}')).toBe("Invalid page");
    expect(saidIn("<html>")).toBe("");
    const { base } = await serve(() => ({ status: 409, body: { message: "pull request already exists for these targets [id: 28, issue_id: 7]" } }));
    const client = httpClient("Gitea", `${base}/`, "token secret");
    await expect(client("x", { method: "POST", act: true })).rejects.toMatchObject({ why: "refused", message: "pull request already exists for these targets" });
    await new Promise((r) => server!.close(r));
    server = undefined;
    const e = await client("x").catch((x: unknown) => x as Error);
    expect(e).toMatchObject({ why: "offline", message: "Gitea does not answer" });
  });
});

describe("GitLab", () => {
  const job = (name: string, status: string, more: object = {}) => ({ id: `gid://gitlab/Ci::Build/${name.length}`, name, status, allowFailure: false, duration: 3, webPath: `/a/-/jobs/1`, stage: { name: "test" }, ...more });
  it("reads a pipeline's jobs as checks", () => {
    const checks = Gitlab.checksOf({ id: "gid://gitlab/Ci::Pipeline/9", status: "FAILED", path: "/p", jobs: { nodes: [job("unit", "FAILED"), job("lint", "FAILED", { allowFailure: true }), job("deploy", "MANUAL"), job("e2e", "RUNNING")] } }, "https://gitlab.com");
    expect(checks.map((c) => `${c.name} ${c.state}`)).toEqual(["test / unit failed", "test / lint skipped", "test / deploy skipped", "test / e2e running"]);
    expect(checks[0]).toMatchObject({ runId: "9", jobId: "4", url: "https://gitlab.com/a/-/jobs/1" });
  });
  it("never passes a pipeline that failed out of sight", () => {
    expect(Gitlab.checksOf({ id: "x/9", status: "FAILED", path: "/p", jobs: { nodes: [job("unit", "SUCCESS")] } }, "https://g").map((c) => c.state)).toEqual(["passed", "failed"]);
    expect(Gitlab.checksOf(null, "https://g")).toEqual([]);
  });
  it("tells a conflict from a rule and from still looking", () => {
    expect(Gitlab.mergeableOf({ detailedMergeStatus: "CONFLICT" })).toEqual({ mergeable: "CONFLICTING", blocked: false });
    expect(Gitlab.mergeableOf({ detailedMergeStatus: "NOT_APPROVED" })).toEqual({ mergeable: "MERGEABLE", blocked: true });
    expect(Gitlab.mergeableOf({ detailedMergeStatus: "CHECKING" })).toEqual({ mergeable: "UNKNOWN", blocked: false });
  });
  it("reads a log without the runner's marks", () => {
    expect(Gitlab.plainLog("section_start:1700000000:step\r\u001b[0K\u001b[31mfailed\u001b[0m\n")).toBe("failed\n");
  });
});

describe("Bitbucket", () => {
  it("offers the base's ways to merge, its default first, in its own words", () => {
    const s = Bitbucket.strategiesOf({ destination: { branch: { merge_strategies: ["merge_commit", "squash", "fast_forward"], default_merge_strategy: "squash" } } });
    expect(s.methods).toEqual(["squash", "merge", "rebase"]);
    expect(s.of("rebase")).toBe("fast_forward");
  });
  it("tells a conflict from another block", () => {
    expect(Bitbucket.mergeabilityOf([{ type: "git_mergeability_check", reason: "conflicts", blocking: true }])).toEqual({ mergeable: "CONFLICTING", blocked: false });
    expect(Bitbucket.mergeabilityOf([{ type: "approvals_check", blocking: true }])).toEqual({ mergeable: "MERGEABLE", blocked: true });
  });
  it("follows the next page by its word, not its address, and keeps the list when one row is gone", async () => {
    const { base, calls } = await serve((c) => {
      const [path] = c.url.split("?");
      if (path!.endsWith("/pullrequests/5")) return { body: { id: 5, state: "OPEN", source: { branch: { name: "a" } }, destination: {} } };
      if (path!.endsWith("/commits"))
        return { body: c.url.includes("page=abc") ? { values: [{ hash: "2".repeat(40), message: "one" }] } : { values: [{ hash: "1".repeat(40), message: "two" }], next: "https://evil.example/x?pagelen=50&page=abc" } };
      if (path!.endsWith("/pullrequests")) return { body: { values: [{ id: 5, title: "T", state: "OPEN", source: { branch: { name: "a" } } }] } };
      if (path!.endsWith("/user")) return { body: { uuid: "{u}", nickname: "ada" } };
      return undefined;
    });
    setForgeLogins([{ kind: "bitbucket", host: "bitbucket.org", name: "Bitbucket", base, authorization: "Basic x" }]);
    const forge = (await forgeOfRemote("https://bitbucket.org/acme/web.git"))!;
    expect((await forge.pulls("open", false)).map((p) => [p.number, p.checks])).toEqual([[5, "none"]]);
    expect((await forge.merged(5)).subjects).toEqual(["one", "two"]);
    expect(calls.some((c) => c.url.includes("page=1"))).toBe(false);
  });
});

describe("Gitea", () => {
  it("offers what the repository allows, its default first", () => {
    expect(Gitea.methodsOf({ allow_squash_merge: true, allow_merge_commits: true, allow_rebase: false, default_merge_style: "squash" })).toEqual(["squash", "merge"]);
  });
  it("waits for a branch it does not know yet, and shows who answered", async () => {
    let asked = 0;
    const { base } = await serve((c) => {
      const [path] = c.url.split("?");
      if (c.method === "POST") return ++asked === 1 ? undefined : { status: 201, body: { number: 3, html_url: "https://codeberg.org/acme/web/pulls/3" } };
      if (path!.endsWith("/user")) return { body: { login: "ada" } };
      if (path!.endsWith("/reviews")) return { body: [{ user: { login: "sam" }, state: "APPROVED" }, { user: { login: "ada" }, state: "REQUEST_REVIEW" }] };
      if (path!.endsWith("/pulls")) return { body: [{ number: 3, title: "T", state: "open", mergeable: true, head: { ref: "a", sha: "1" }, base: { ref: "main" }, requested_reviewers: [{ login: "sam" }, { login: "ada" }] }] };
      return { body: { state: "success", statuses: [] } };
    });
    setForgeLogins([{ kind: "gitea", host: "codeberg.org", name: "Codeberg", base, authorization: "token x" }]);
    const forge = (await forgeOfRemote("https://codeberg.org/acme/web.git"))!;
    expect(await forge.create({ head: "a", base: "main", title: "T", body: "", reviewers: [], draft: false })).toEqual({ number: 3, url: "https://codeberg.org/acme/web/pulls/3" });
    expect(asked).toBe(2);
    expect(await forge.pulls("open", false)).toMatchObject([{ reviewDecision: "APPROVED", reviewers: ["sam", "ada"], reviewRequested: true }]);
  });
});

describe("GitLab's own command", () => {
  it("answers in place of a token", async () => {
    expect(parseIncluded("HTTP/2.0 404 Not Found\r\nA: b\r\n\r\n{\"message\":\"x\"}")).toEqual({ status: 404, text: '{"message":"x"}' });
    expect(parseIncluded("Get https://x: no such host")).toBeNull();
    const bin = join(dir, "glab");
    writeFileSync(bin, `#!/bin/sh\nprintf 'HTTP/2.0 200 OK\\nX: y\\n\\n{"username":"ada","id":7,"args":"%s"}' "$*"\n`);
    chmodSync(bin, 0o755);
    process.env.AFTERMATH_TEST_GLAB_BIN = bin;
    expect(await (await forgeOfRemote("git@gitlab.com:acme/web.git"))!.me()).toEqual({ login: "ada", name: "", id: "7" });
  });
});

describe("the accounts", () => {
  const world = <A>(test: (a: Effect.Success<ReturnType<typeof makeForgeAccounts>>) => Effect.Effect<A, unknown, SqlClient.SqlClient>, sealed = true) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* Layer.build(dbLayer(dir));
          return yield* makeForgeAccounts(sealed ? makeSealer(Buffer.alloc(32, 7)) : undefined).pipe(Effect.flatMap(test), Effect.provideContext(db));
        }),
      ) as Effect.Effect<A>,
    );
  const reason = (e: Effect.Effect<unknown, unknown, SqlClient.SqlClient>) => e.pipe(Effect.flip, Effect.map((x) => (x as { reason: string }).reason));

  it("are tried, sealed, used at once, and gone when removed", async () => {
    const TOKEN = "0123456789abcdef";
    const { base, calls } = await serve((c) => (c.url.startsWith("/api/v1/user") && c.auth === `token ${TOKEN}` ? { body: { login: "ada" } } : c.url === "/api/v1/user" ? { status: 401 } : undefined));
    const port = new URL(base).port;
    await world((a) =>
      Effect.gen(function* () {
        expect(yield* reason(a.connect("gitea", base, "", "wrong-token-1"))).toBe("token");
        expect(yield* a.connect("gitea", `${base}/acme/web`, "", TOKEN)).toEqual({ kind: "gitea", host: "127.0.0.1", name: "Gitea", login: "ada", via: "token" });
        const sql = yield* SqlClient.SqlClient;
        expect(JSON.stringify(yield* sql`SELECT * FROM forge_accounts`)).not.toContain(TOKEN);
        expect(placeOf(`http://127.0.0.1:${port}/acme/web`)?.path).toBe("acme/web");
        expect((yield* a.list).accounts).toHaveLength(1);
        yield* a.disconnect("127.0.0.1");
        expect(placeOf(`http://127.0.0.1:${port}/acme/web`)).toBeNull();
      }),
    );
    expect(calls.find((c) => c.url.includes("forgejo"))?.auth).toBe("");
  });

  it("need a way to seal, an address, and a whole Bitbucket sign-in", async () => {
    expect(await world((a) => reason(a.connect("gitea", "", "", "12345678")), false)).toBe("locked");
    expect(await world((a) => reason(a.connect("gitlab", "http://gitlab.acme.io", "", "12345678")))).toBe("address");
    expect(await world((a) => reason(a.connect("bitbucket", "", "ada", "12345678")))).toBe("token");
  });
});

it("a token of the environment goes to the host it was set for, never to another one", () => {
  const env = { GITLAB_TOKEN: "t", PATH: "/bin" };
  expect(glabEnv("gitlab.com", env)).toEqual(env);
  expect(glabEnv("git.example.com", env)).toEqual({ PATH: "/bin" });
  expect(glabEnv("git.example.com", { ...env, GITLAB_HOST: "https://git.example.com/" }).GITLAB_TOKEN).toBe("t");
  expect(glabEnv("gitlab.com", { ...env, GITLAB_HOST: "git.example.com" }).GITLAB_TOKEN).toBeUndefined();
});

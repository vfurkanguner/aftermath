import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/*
 * A stand-in Gitea on a free loopback port, with one repository (`acme/beacon-api`) whose branches
 * are in a bare folder: the calls the app makes, with a token that it checks. The project's origin
 * is its https address; git itself is sent to the folder by `insteadOf`.
 */

export const GITEA_TOKEN = "e2e-gitea-token-0001";
const REPO = "acme/beacon-api";

export interface GiteaPull {
  readonly number: number;
  readonly head: string;
  readonly title: string;
  readonly body: string;
  merged: boolean;
}

export async function fakeGitea(bare: string) {
  const git = (...args: string[]) => execFileSync("git", ["--git-dir", bare, ...args], { stdio: "pipe" }).toString().trim();
  const pulls: GiteaPull[] = [];
  const merges: unknown[] = [];
  /** The state of every commit's one check. */
  let check = "success";
  const ada = { login: "ada", full_name: "Ada Lin" };
  const sha = (b: string) => git("rev-parse", b);
  const at = new Date(Date.now() - 20 * 60_000).toISOString();
  let base = "";
  const pullOf = (p: GiteaPull) => ({
    number: p.number,
    html_url: `${base}/${REPO}/pulls/${p.number}`,
    title: p.title,
    body: p.body,
    state: p.merged ? "closed" : "open",
    merged: p.merged,
    mergeable: true,
    head: { ref: p.head, sha: sha(p.head), repo_id: 1 },
    base: { ref: "main", repo_id: 1 },
    user: ada,
    additions: 1,
    deletions: 0,
    changed_files: 1,
    comments: 0,
    created_at: at,
    updated_at: at,
    ...(p.merged ? { merged_at: at } : {}),
  });
  const answer = (method: string, url: URL, body: Record<string, unknown>): unknown => {
    const path = url.pathname.replace("/api/v1/", "");
    if (path === "user") return ada;
    const rest = path.startsWith(`repos/${REPO}`) ? path.slice(`repos/${REPO}`.length + 1) : null;
    if (rest === null) return undefined;
    if (rest === "") return { default_branch: "main", owner: { login: "acme" }, default_merge_style: "squash" };
    if (rest === "reviewers") return [{ login: "mert", full_name: "Mert Kaya" }];
    if (rest === "labels") return [{ name: "bug" }];
    if (rest.startsWith("branches/")) return { protected: false };
    if (rest.startsWith("commits/")) return { statuses: [{ context: "ci/test", status: check, target_url: "https://ci.example/1" }] };
    if (rest === "issues") return url.searchParams.get("state") === "open" ? [{ number: 9, html_url: `${base}/${REPO}/issues/9`, title: "Sign-in link expires too soon", state: "open", user: ada, labels: [{ name: "bug" }], assignees: [], created_at: at, updated_at: at }] : [];
    if (rest === "pulls" && method === "POST") {
      const p: GiteaPull = { number: 12 + pulls.length, head: String(body.head), title: String(body.title), body: String(body.body), merged: false };
      pulls.push(p);
      return pullOf(p);
    }
    if (rest === "pulls") return pulls.filter((p) => p.merged === (url.searchParams.get("state") === "closed")).map(pullOf);
    const one = /^(?:pulls|issues)\/(\d+)(?:\/(\w+)|\.diff)?$/.exec(rest);
    const p = pulls.find((x) => String(x.number) === one?.[1]);
    if (p === undefined) return undefined;
    if (rest.endsWith(".diff")) return git("diff", `main...${p.head}`);
    if (one?.[2] === "merge") {
      merges.push(body);
      p.merged = true;
      return "";
    }
    if (one?.[2] === "commits") return [{ sha: sha(p.head), commit: { message: git("log", "-1", "--format=%s", p.head), author: { name: "Ada", date: at } } }];
    return one?.[2] === undefined ? pullOf(p) : [];
  };
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (d: Buffer) => (text += d.toString()));
    req.on("end", () => {
      if (req.headers.authorization !== `token ${GITEA_TOKEN}`) return void res.writeHead(401).end('{"message":"token is required"}');
      const said = answer(req.method ?? "GET", new URL(req.url ?? "/", base), text === "" ? {} : (JSON.parse(text) as Record<string, unknown>));
      if (said === undefined) return void res.writeHead(404).end('{"message":"not found"}');
      res.writeHead(200).end(typeof said === "string" ? said : JSON.stringify(said));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    address: base,
    origin: `https://127.0.0.1/${REPO}.git`,
    pulls,
    merges,
    setCheck: (state: string) => void (check = state),
    close: () => new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    }),
  };
}

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/*
 * A stand-in `gh` (`AFTERMATH_TEST_GH_BIN`) for pull requests: every repository's are kept in one JSON
 * file, which the test reads and changes (checks, conflicts) and the app opens and merges in. The
 * branches themselves are in bare remotes beside it.
 */

export interface FakePull {
  number: number;
  state: "OPEN" | "MERGED" | "CLOSED";
  head: string;
  checks: unknown[];
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  mergedAt: string | null;
  title: string;
  body: string;
}

const run = (name: string, status: string, conclusion: string) => ({ name, status, conclusion, detailsUrl: "https://github.com/acme/repo/actions/runs/7/job/8" });
export const PASSED = (name: string) => run(name, "COMPLETED", "SUCCESS");
export const FAILED = (name: string) => run(name, "COMPLETED", "FAILURE");
export const RUNNING = (name: string) => run(name, "IN_PROGRESS", "");

const GH = `
const fs = require("node:fs"), path = require("node:path"), { execFileSync } = require("node:child_process");
const file = process.env.FAKE_GH_STATE, a = process.argv.slice(2);
const git = (...x) => execFileSync("git", x).toString().trim();
const remote = git("remote", "get-url", "origin").replace("file://", ""), repo = path.basename(remote, ".git");
const s = JSON.parse(fs.readFileSync(file, "utf8")), me = s[repo];
const opt = (n) => { const i = a.findIndex((x) => x === "--" + n || x.startsWith("--" + n + "=")); return i < 0 ? undefined : a[i].includes("=") ? a[i].slice(n.length + 3) : a[i + 1]; };
const out = (v) => process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
const save = () => fs.writeFileSync(file, JSON.stringify(s));
const pr = me.prs[a[2]], cmd = a[0] + " " + a[1];
const sha = (b) => git("--git-dir", remote, "rev-parse", b);
if (cmd === "repo view") out(a.includes("defaultBranchRef") ? "main" : { squashMergeAllowed: true, mergeCommitAllowed: true, rebaseMergeAllowed: false });
else if (cmd === "pr list") out(Object.values(me.prs).filter((x) => x.head === opt("head") && x.state === "OPEN").map((x) => ({ number: x.number, url: "https://github.com/o/" + repo + "/pull/" + x.number, isCrossRepository: false })));
else if (cmd === "pr create") {
  const n = me.next++;
  me.prs[n] = { number: n, state: "OPEN", head: opt("head"), checks: me.checks, mergeable: "MERGEABLE", mergedAt: null, title: opt("title"), body: fs.readFileSync(0, "utf8") };
  save();
  out("https://github.com/o/" + repo + "/pull/" + n + "\\n");
} else if (cmd === "pr view") {
  if (a.includes("id")) out("ID" + pr.number);
  else out({ number: pr.number, state: pr.state, headRefOid: sha(pr.head), headRefName: pr.head, mergeable: pr.mergeable, mergeStateStatus: pr.blocked ? "BLOCKED" : "CLEAN", mergedAt: pr.mergedAt, statusCheckRollup: pr.checks });
} else if (cmd === "pr merge") {
  if (sha(pr.head) !== opt("match-head-commit")) { process.stderr.write("head changed"); process.exit(1); }
  pr.state = "MERGED"; pr.mergedAt = new Date().toISOString();
  save();
} else if (cmd === "run view") out("job\\tstep\\t2026-01-01T00:00:00.0Z the photo is missing\\n");
else if (cmd === "api graphql") {
  const n = me.next++;
  me.prs[n] = { number: n, state: "OPEN", head: "main", checks: [], mergeable: "MERGEABLE", mergedAt: null, title: "Revert", body: "" };
  save();
  out({ number: n, url: "https://github.com/o/" + repo + "/pull/" + n });
}
`;

export function fakeGithub(dir: string, repos: Record<string, { readonly path: string; readonly next: number; readonly checks: unknown[] }>) {
  const [bin, file] = [join(dir, "gh"), join(dir, "github.json")];
  type State = Record<string, { prs: Record<string, FakePull>; next: number; checks: unknown[] }>;
  const read = (): State => JSON.parse(readFileSync(file, "utf8")) as State;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
  writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(repos).map(([name, r]) => [name, { prs: {}, next: r.next, checks: r.checks }]))));
  writeFileSync(bin, `#!${process.execPath}\nprocess.env.FAKE_GH_STATE = ${JSON.stringify(file)};\n${GH}`, { mode: 0o755 });
  for (const [name, r] of Object.entries(repos)) {
    git(dir, "init", "-q", "--bare", "-b", "main", join(dir, `${name}.git`));
    git(r.path, "remote", "add", "origin", `file://${join(dir, `${name}.git`)}`);
    git(r.path, "push", "-q", "origin", "main");
  }
  return {
    env: { AFTERMATH_TEST_GH_BIN: bin, AFTERMATH_TEST_GIT_FILE_REMOTE: "on" },
    pulls: (repo: string): FakePull[] => Object.values(read()[repo]!.prs),
    change: (repo: string, number: number, to: Partial<FakePull>): void => {
      const s = read();
      Object.assign(s[repo]!.prs[number]!, to);
      writeFileSync(file, JSON.stringify(s));
    },
  };
}

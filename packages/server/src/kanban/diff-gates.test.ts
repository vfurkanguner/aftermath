import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { checkDiffGates, DIFF_GATES_UNREAD_COPY, findSecrets, maskSecret, nestedRepoCopy, readDiffGates } from "./diff-gates.js";

/** C0 §3: the rule-file and secret gates over a card's change since its base. */

// Built at run time, so this file never holds a string the scanner (or another) would flag.
const ghp = "ghp" + "_" + "a1B2c3D4e5".repeat(3) + "f6G7h8";
const aws = "AKI" + "A" + "ABCDEFGHIJKLMNOP";
const keyHeader = "-----BEGIN " + "RSA PRIVATE KEY" + "-----";
const ant = "sk-" + "ant-" + "api03-" + "x".repeat(30);

let root = "";
let tree = "";
let baseSha = "";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
  });
const gates = () => Effect.runPromise(checkDiffGates(tree, baseSha));

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-gates-")));
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "AGENTS.md"), "agents\n");
  writeFileSync(join(root, "CLAUDE.md"), "rules\n");
  writeFileSync(join(root, "keys.txt"), "one\ntwo\nthree\n");
  // A secret already at the base is not the card's: never reported.
  writeFileSync(join(root, "old.env"), `KEY=${ant}\n`);
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
  baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root }).toString().trim();
  git(root, "worktree", "add", "-q", ".aftermath/worktrees/x", "-b", "aftermath/x");
  tree = join(root, ".aftermath", "worktrees", "x");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

test("findSecrets: each pattern, masked to its first four characters", () => {
  expect(findSecrets(`token = "${ghp}"`)).toEqual([{ kind: "GitHub token", masked: "ghp_…" }]);
  expect(findSecrets(`id=${aws}`)).toEqual([{ kind: "AWS access key id", masked: "AKIA…" }]);
  expect(findSecrets(keyHeader)).toEqual([{ kind: "private key", masked: "----…" }]);
  // `sk-proj-…` is one secret, not also a plain `sk-` key.
  expect(findSecrets("sk-" + "proj-" + "Z".repeat(48))).toHaveLength(1);
  expect(maskSecret("abcdefgh")).toBe("abcd…");
});

test("findSecrets: a bare prefix or a pattern is no hit", () => {
  expect(findSecrets("tokens start with ghp_ or sk-ant- or xoxb-")).toEqual([]);
  expect(findSecrets("/gh[pos]_[A-Za-z0-9]{36,}/g, AKIA[0-9A-Z]{16}")).toEqual([]);
  expect(findSecrets("-----BEGIN PUBLIC KEY-----")).toEqual([]);
});

test("a clean change passes both gates", async () => {
  writeFileSync(join(tree, "src.ts"), "export const a = 1;\n");
  expect(await gates()).toEqual({ ruleFiles: [], ruleFileStates: [], secrets: [] });
});

test("a committed GitHub token is found with its line, masked", async () => {
  writeFileSync(join(tree, "config.ts"), `export const a = 1;\nexport const token = "${ghp}";\n`);
  git(tree, "add", "config.ts");
  git(tree, "commit", "-q", "-m", "token");
  const got = await gates();
  expect(got.secrets).toContainEqual({ file: "config.ts", line: 2, kind: "GitHub token", masked: "ghp_…" });
  // The secret itself never leaves the scanner.
  expect(JSON.stringify(got)).not.toContain(ghp);
});

test("an AWS key in an untracked file is found", async () => {
  mkdirSync(join(tree, "deploy"), { recursive: true });
  writeFileSync(join(tree, "deploy", "creds.txt"), `x\ny\naws_access_key_id = ${aws}\n`);
  const got = await gates();
  expect(got.secrets).toContainEqual({ file: "deploy/creds.txt", line: 3, kind: "AWS access key id", masked: "AKIA…" });
});

test("a private-key header in an unstaged edit is found at its new line", async () => {
  writeFileSync(join(tree, "keys.txt"), `one\n${keyHeader}\ntwo\nthree\n`);
  const got = await gates();
  expect(got.secrets).toContainEqual({ file: "keys.txt", line: 2, kind: "private key", masked: "----…" });
});

test("a secret already at the base is ignored", async () => {
  const got = await gates();
  expect(got.secrets.some((s) => s.file === "old.env")).toBe(false);
  // Touching the file elsewhere still reports only the added lines.
  writeFileSync(join(tree, "old.env"), `KEY=${ant}\nOTHER=1\n`);
  expect((await gates()).secrets.some((s) => s.file === "old.env")).toBe(false);
});

test("a deleted AGENTS.md and a renamed CLAUDE.md are rule files", async () => {
  unlinkSync(join(tree, "AGENTS.md"));
  renameSync(join(tree, "CLAUDE.md"), join(tree, "RULES.md"));
  const got = await gates();
  expect(got.ruleFiles).toEqual(["AGENTS.md", "CLAUDE.md"]);
  // Both deletions from the card's point of view: no content left to hash.
  expect(got.ruleFileStates).toEqual([
    { path: "AGENTS.md", sha256: null },
    { path: "CLAUDE.md", sha256: null },
  ]);
});

test("a nested, case-varied rule file is listed", async () => {
  mkdirSync(join(tree, ".Claude"), { recursive: true });
  writeFileSync(join(tree, ".Claude", "settings.json"), "{}\n");
  mkdirSync(join(tree, "docs"), { recursive: true });
  writeFileSync(join(tree, "docs", "claude.md"), "x\n");
  const got = await gates();
  expect(got.ruleFiles).toEqual([".Claude/settings.json", "AGENTS.md", "CLAUDE.md", "docs/claude.md"]);
});

test("a text file marked binary by .gitattributes is still scanned", async () => {
  writeFileSync(join(tree, ".gitattributes"), "hidden.txt -diff\n");
  writeFileSync(join(tree, "hidden.txt"), "plain\n");
  git(tree, "add", ".gitattributes", "hidden.txt");
  git(tree, "commit", "-q", "-m", "hide");
  writeFileSync(join(tree, "hidden.txt"), `plain\n${ghp}\n`);
  const got = await gates();
  expect(got.secrets).toContainEqual({ file: "hidden.txt", line: 2, kind: "GitHub token", masked: "ghp_…" });
});

// C0-5 review, finding 4: git ends a `+++ b/<name>` holding a space with a TAB.
test("a secret in a file whose name has a space is reported at that path", async () => {
  writeFileSync(join(tree, "my config.ts"), "base\n");
  git(tree, "add", "my config.ts");
  git(tree, "commit", "-q", "-m", "spaced");
  writeFileSync(join(tree, "my config.ts"), `base\n${ghp}\n`);
  const got = await gates();
  expect(got.secrets).toContainEqual({ file: "my config.ts", line: 2, kind: "GitHub token", masked: "ghp_…" });
});

// C0-5 review, finding 5: an untracked nested repository is named, not a bare "could not check".
test("an untracked nested repository is named in the refusal", async () => {
  const nested = join(tree, "vendor", "lib");
  mkdirSync(nested, { recursive: true });
  git(nested, "init", "-q");
  writeFileSync(join(nested, "a.txt"), "x\n");
  const got = await Effect.runPromise(readDiffGates(tree, baseSha));
  expect(got).toEqual({ unread: nestedRepoCopy(["vendor/lib/"]) });
  rmSync(join(tree, "vendor"), { recursive: true, force: true });
  // Gone again: the gates read as before.
  expect("unread" in (await Effect.runPromise(readDiffGates(tree, baseSha)))).toBe(false);
  // A path that is no worktree at all: the generic copy (fail closed).
  expect(await Effect.runPromise(readDiffGates(join(root, "nowhere"), baseSha))).toEqual({ unread: DIFF_GATES_UNREAD_COPY });
});

test("generated e2e output (e2e/artifacts): uncommitted churn is not scanned, a committed secret is; a rule file there counts", async () => {
  mkdirSync(join(tree, "e2e", "artifacts", "phase-1"), { recursive: true });
  writeFileSync(join(tree, "e2e", "artifacts", "phase-1", "rejects-bad-token.json"), `{"token":"${ghp}"}\n`);
  // A test run's uncommitted churn: not the card's work, not scanned.
  expect((await gates()).secrets.filter((s) => s.file.startsWith("e2e/artifacts/"))).toEqual([]);
  // The same token in a real spec is found.
  writeFileSync(join(tree, "e2e", "token.spec.ts"), `const t = "${ghp}";\n`);
  expect((await gates()).secrets).toContainEqual({ file: "e2e/token.spec.ts", line: 1, kind: "GitHub token", masked: "ghp_…" });
  rmSync(join(tree, "e2e", "token.spec.ts"));
  // Committed by the card, it is the card's change: found, at its committed line.
  git(tree, "add", "e2e/artifacts");
  git(tree, "commit", "-q", "-m", "artifact");
  expect((await gates()).secrets).toContainEqual({
    file: "e2e/artifacts/phase-1/rejects-bad-token.json",
    line: 1,
    kind: "GitHub token",
    masked: "ghp_…",
  });
  // A committed artifact git calls binary (`-diff`) is read from the commit.
  writeFileSync(join(tree, ".gitattributes"), "*.log -diff\n");
  writeFileSync(join(tree, "e2e", "artifacts", "phase-1", "run.log"), `ok\nkey=${aws}\n`);
  git(tree, "add", ".gitattributes", "e2e/artifacts");
  git(tree, "commit", "-q", "-m", "log");
  expect((await gates()).secrets).toContainEqual({ file: "e2e/artifacts/phase-1/run.log", line: 2, kind: "AWS access key id", masked: "AKIA…" });
  // A rule file there is still listed, committed or not.
  writeFileSync(join(tree, "e2e", "artifacts", "phase-1", "CLAUDE.md"), "rules\n");
  expect((await gates()).ruleFiles).toContain("e2e/artifacts/phase-1/CLAUDE.md");
});

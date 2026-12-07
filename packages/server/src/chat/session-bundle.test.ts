import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { cliProjectFolderName } from "../sandbox/policy.js";
import { findSessionFiles, rewriteCwdLine, writeSessionFiles } from "./session-bundle.js";

const SID = "0b5c1a52-8a3b-4c51-9a57-1f2d3e4f5a6b";
let base = "";

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "aftermath-session-bundle-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

test("only the top-level cwd is rewritten; other lines are kept as they are", () => {
  const line = JSON.stringify({ parentUuid: null, cwd: "/a/x", sessionId: SID, message: { content: [{ type: "text", text: '"cwd":"/a/x"' }], cwd: "/a/x" } });
  const rewritten = JSON.parse(rewriteCwdLine(line, "/b/y")) as { cwd: string; message: { cwd: string; content: { text: string }[] } };
  expect(rewritten.cwd).toBe("/b/y");
  expect(rewritten.message.cwd).toBe("/a/x");
  expect(rewritten.message.content[0]?.text).toBe('"cwd":"/a/x"');
  expect(rewriteCwdLine("not json {", "/b/y")).toBe("not json {");
  expect(rewriteCwdLine('{"type":"summary"}', "/b/y")).toBe('{"type":"summary"}');
  expect(rewriteCwdLine("[1,2]", "/b/y")).toBe("[1,2]");
});

test("the source's files are found with their subagent folder; the target's land under its cwd's folder", async () => {
  const from = join(base, "from");
  const folder = join(from, "projects", "-a-x");
  mkdirSync(join(folder, SID, "subagents"), { recursive: true });
  writeFileSync(join(folder, `${SID}.jsonl`), `${JSON.stringify({ cwd: "/a/x", n: 1 })}\nbroken\n`);
  writeFileSync(join(folder, SID, "subagents", "agent-1.jsonl"), `${JSON.stringify({ cwd: "/a/x", n: 2 })}\n`);
  writeFileSync(join(folder, SID, "tool.txt"), "raw");
  symlinkSync("/etc/hosts", join(folder, SID, "link.txt"));
  const files = await findSessionFiles(from, SID);
  expect(files.map((f) => f.rel).sort()).toEqual([`${SID}.jsonl`, `${SID}/subagents/agent-1.jsonl`, `${SID}/tool.txt`]);
  expect(await findSessionFiles(from, "../escape")).toEqual([]);
  expect(await findSessionFiles(join(base, "none"), SID)).toEqual([]);

  const to = join(base, "to");
  const cwd = "/Users/b/repo/.aftermath/worktrees/x";
  const written = await writeSessionFiles(to, cwd, files.map((f) => ({ rel: f.rel, from: f.path })));
  expect(written).toBe(join(to, "projects", cliProjectFolderName(cwd)));
  expect(readFileSync(join(written, `${SID}.jsonl`), "utf8")).toBe(`${JSON.stringify({ cwd, n: 1 })}\nbroken\n`);
  expect(readFileSync(join(written, SID, "subagents", "agent-1.jsonl"), "utf8")).toBe(`${JSON.stringify({ cwd, n: 2 })}\n`);
  expect(readFileSync(join(written, SID, "tool.txt"), "utf8")).toBe("raw");
  // Only files a write made are reported (what a rollback may delete); an overwrite is not one.
  const created: string[] = [];
  await writeSessionFiles(to, cwd, files.map((f) => ({ rel: f.rel, from: f.path })), created);
  expect(created).toEqual([]);
  const fresh: string[] = [];
  await writeSessionFiles(join(base, "to2"), cwd, files.map((f) => ({ rel: f.rel, from: f.path })), fresh);
  expect(fresh.length).toBe(3);
});

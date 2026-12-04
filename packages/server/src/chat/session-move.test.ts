import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { parseAuthIdentity } from "../accounts/account-cli.js";
import { copySessionTranscript } from "./session-move.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), "session-move-"));
  dirs.push(dir);
  return dir;
};

const SESSION = "0b6f3d2e-1c4a-4b9e-9f0a-2d7c5e8a1b3c";

test("copies a session transcript and its subagent folder into the other account's projects", async () => {
  const root = fresh();
  const a = join(root, "a");
  const b = join(root, "b");
  const folder = join(a, "projects", "-Users-me-proj");
  mkdirSync(join(folder, SESSION, "subagents"), { recursive: true });
  writeFileSync(join(folder, `${SESSION}.jsonl`), "line-1\n");
  writeFileSync(join(folder, SESSION, "subagents", "agent-1.jsonl"), "sub\n");
  writeFileSync(join(folder, "other.jsonl"), "not this one\n");

  expect(await copySessionTranscript(a, b, SESSION)).toBe(true);
  const target = join(b, "projects", "-Users-me-proj");
  expect(readFileSync(join(target, `${SESSION}.jsonl`), "utf8")).toBe("line-1\n");
  expect(readFileSync(join(target, SESSION, "subagents", "agent-1.jsonl"), "utf8")).toBe("sub\n");
  expect(existsSync(join(target, "other.jsonl"))).toBe(false);

  // Moved back after more turns: the newer copy overwrites the older one.
  writeFileSync(join(target, `${SESSION}.jsonl`), "line-1\nline-2\n");
  expect(await copySessionTranscript(b, a, SESSION)).toBe(true);
  expect(readFileSync(join(folder, `${SESSION}.jsonl`), "utf8")).toBe("line-1\nline-2\n");
});

test("nothing to copy, the same dir, or an unsafe id", async () => {
  const root = fresh();
  const a = join(root, "a");
  mkdirSync(join(a, "projects", "x"), { recursive: true });
  expect(await copySessionTranscript(a, join(root, "b"), SESSION)).toBe(false);
  expect(await copySessionTranscript(join(root, "missing"), join(root, "b"), SESSION)).toBe(false);
  expect(await copySessionTranscript(a, a, SESSION)).toBe(true);
  expect(await copySessionTranscript(a, join(root, "b"), "../../etc/passwd")).toBe(false);
});

test("parseAuthIdentity reads the login fields of auth status JSON", () => {
  expect(
    parseAuthIdentity(
      JSON.stringify({ loggedIn: true, email: "me@example.com", orgName: "Org", subscriptionType: "max", authMethod: "claude.ai", orgId: "x" }),
    ),
  ).toEqual({ name: null, email: "me@example.com", orgName: "Org", plan: "max", authMethod: "claude.ai" });
  expect(parseAuthIdentity(JSON.stringify({ loggedIn: true, authMethod: "api_key" }))).toEqual({
    name: null,
    email: null,
    orgName: null,
    plan: null,
    authMethod: "api_key",
  });
  expect(parseAuthIdentity(JSON.stringify({ loggedIn: false, email: "me@example.com" }))).toBeNull();
  expect(parseAuthIdentity("CONFIG=/x ARGS=auth status")).toBeNull();
  expect(parseAuthIdentity("[1,2]")).toBeNull();
});

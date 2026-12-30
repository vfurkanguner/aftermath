import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import { githubHere, parseGithubSignIn, readGithubSignIn, signInToGithub, signOutOfGithub } from "./github-sign-in.js";

const TOKEN = "gho_abcdefghijklmnopqrstuvwxyz0123456789";
/** `gh` with its sign-in in `$HOME/gh-token`; GitHub takes tokens that start with `gho_`. */
const GH = `#!/bin/sh
f="$HOME/gh-token"
case "$1 $2" in
  "auth token") [ -f "$f" ] && cat "$f" || { echo "not logged in; run gh auth login" >&2; exit 1; } ;;
  "auth login") read -r t; case "$t" in gho_*) printf %s "$t" > "$f" ;; *) echo "HTTP 401" >&2; exit 1 ;; esac ;;
  "auth setup-git") touch "$HOME/git-set-up" ;;
  "auth logout") rm "$f" ;;
  "config get") echo ada ;;
  *) exit 2 ;;
esac
`;
let base = "";
const home = (name: string) => {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  vi.stubEnv("HOME", dir);
  return dir;
};
const config = (...args: string[]) => execFileSync("git", ["config", "--global", ...args], { encoding: "utf8" }).trim();

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "github-sign-in-"));
  writeFileSync(join(base, "gh"), GH);
  chmodSync(join(base, "gh"), 0o755);
});
afterEach(() => vi.unstubAllEnvs());
afterAll(() => rmSync(base, { recursive: true, force: true }));

test("this Mac's sign-in works on the host, with the owner's name for commits, until it is taken off", async () => {
  vi.stubEnv("AFTERMATH_TEST_GH_BIN", join(base, "gh"));
  writeFileSync(join(home("mac"), "gh-token"), TOKEN);
  config("user.name", "Ada");
  config("user.email", "ada@example.com");
  const mine = await Effect.runPromise(readGithubSignIn);
  expect(mine).toEqual({ token: TOKEN, name: "Ada", email: "ada@example.com" });

  const host = home("host");
  config("user.name", "Set there");
  expect(await Effect.runPromise(githubHere)).toEqual({ state: "signed-out", account: null });
  const given = parseGithubSignIn(JSON.parse(JSON.stringify(mine)))!;
  expect(await Effect.runPromise(signInToGithub(given))).toEqual({ state: "connected", account: "ada" });
  expect(existsSync(join(host, "git-set-up"))).toBe(true);
  // Only what was not set there.
  expect([config("user.name"), config("user.email")]).toEqual(["Set there", "ada@example.com"]);
  expect(await Effect.runPromise(signOutOfGithub)).toEqual({ state: "signed-out", account: null });
});

test("no sign-in to hand over, one GitHub refuses, and what is not a token", async () => {
  vi.stubEnv("AFTERMATH_TEST_GH_BIN", join(base, "gh"));
  home("empty");
  expect(await Effect.runPromise(readGithubSignIn)).toBe("no-auth");
  expect(await Effect.runPromise(signInToGithub({ token: "ghp_abcdefghijklmnopqrstuvwxyz", name: null, email: null }))).toEqual({ state: "signed-out", account: null, failure: "failed" });
  vi.stubEnv("AFTERMATH_TEST_GH_BIN", join(base, "none"));
  expect(await Effect.runPromise(readGithubSignIn)).toBe("no-gh");
  expect(await Effect.runPromise(githubHere)).toEqual({ state: "unavailable", account: null });
  for (const body of [null, {}, { token: "short" }, { token: `${TOKEN}\n--x` }]) expect(parseGithubSignIn(body)).toBeNull();
  expect(parseGithubSignIn({ token: TOKEN, name: "a\nb", email: 3 })).toEqual({ token: TOKEN, name: null, email: null });
});

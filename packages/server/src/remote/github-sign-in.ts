import { execFile } from "node:child_process";
import { homedir } from "node:os";
import type { HostGithub } from "@aftermath/contracts";
import { Effect } from "effect";
import { runGh, unavailable } from "../git/gh.js";

/*
 * GitHub on a cloud host with the sign-in of its owner's Mac: the Mac reads `gh`'s token when the
 * owner presses Connect and sends it over the two machines' own encrypted link; the host gives it to
 * its `gh`, which keeps it and answers git there. Aftermath stores it on neither side and logs none
 * of it. Commits made there get the owner's name when the host has none.
 */

export interface GithubSignIn {
  readonly token: string;
  readonly name: string | null;
  readonly email: string | null;
}

const HOST = ["--hostname", "github.com"];
const TOKEN = /^[A-Za-z0-9_]{20,255}$/;
/** What a git setting may hold: one line. */
const line = (v: unknown): string | null => {
  const text = typeof v === "string" ? v.trim() : "";
  return text !== "" && text.length <= 200 && !/[\0\r\n]/.test(text) ? text : null;
};

/** `git config --global` with these; null: it did not answer (a setting that is not there). */
const gitConfig = (...args: string[]): Effect.Effect<string | null> =>
  Effect.callback((resume) => {
    execFile("git", ["config", "--global", ...args], { cwd: homedir(), timeout: 10_000 }, (error, stdout) => resume(Effect.succeed(error === null ? line(stdout) : null)));
  });

/** This Mac's, or why there is none to hand over. */
export const readGithubSignIn: Effect.Effect<GithubSignIn | "no-gh" | "no-auth"> = Effect.gen(function* () {
  const r = yield* runGh(homedir(), ["auth", "token", ...HOST]);
  if (!r.ok) return unavailable(r).reason === "no-gh" ? "no-gh" : "no-auth";
  const token = r.stdout.trim();
  if (!TOKEN.test(token)) return "no-auth";
  return { token, name: yield* gitConfig("--get", "user.name"), email: yield* gitConfig("--get", "user.email") };
});

export const parseGithubSignIn = (body: unknown): GithubSignIn | null => {
  const { token, name, email } = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  return typeof token === "string" && TOKEN.test(token) ? { token, name: line(name), email: line(email) } : null;
};

/** How this host is signed in to GitHub. */
export const githubHere: Effect.Effect<HostGithub> = Effect.gen(function* () {
  const token = yield* runGh(homedir(), ["auth", "token", ...HOST]);
  if (!token.ok) return { state: token.failure === "missing" ? ("unavailable" as const) : ("signed-out" as const), account: null };
  const user = yield* runGh(homedir(), ["config", "get", "user", "--host", "github.com"]);
  return { state: "connected" as const, account: user.ok ? line(user.stdout) : null };
});

export const signInToGithub = ({ token, name, email }: GithubSignIn): Effect.Effect<HostGithub> =>
  Effect.gen(function* () {
    // No keyring in a container: its file, which sandboxed commands may not read (`sandbox/policy.ts`).
    const done = yield* runGh(homedir(), ["auth", "login", ...HOST, "--git-protocol", "https", "--insecure-storage", "--with-token"], { stdin: `${token}\n` });
    const git = done.ok ? yield* runGh(homedir(), ["auth", "setup-git", ...HOST]) : done;
    if (!git.ok) return { ...(yield* githubHere), failure: "failed" as const };
    for (const [key, value] of [["user.name", name], ["user.email", email]] as const) {
      if (value !== null && (yield* gitConfig("--get", key)) === null) yield* gitConfig(key, value);
    }
    return yield* githubHere;
  });

export const signOutOfGithub: Effect.Effect<HostGithub> = Effect.gen(function* () {
  const out = yield* runGh(homedir(), ["auth", "logout", ...HOST]);
  const now = yield* githubHere;
  return out.ok || now.state !== "connected" ? now : { ...now, failure: "failed" as const };
});

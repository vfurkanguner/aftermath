import { homedir } from "node:os";
import { Effect } from "effect";
import { cliEnv, resolveGlab, runCli } from "../gh.js";
import { type Answer, checked, type Client, withQuery } from "./client.js";
import { ForgeError } from "./types.js";

/* GitLab through the owner's own `glab`: its token stays inside it, as GitHub's inside `gh`. */

const MAX_OUTPUT = 8 * 1024 * 1024;
const STATUS = /^HTTP\/[\d.]+ (\d{3})/;

/** `glab api --include`'s answer: the status line, headers, an empty line, the body (pure). */
export const parseIncluded = (out: string): { readonly status: number; readonly text: string } | null => {
  const status = Number(STATUS.exec(out)?.[1] ?? 0);
  const end = /\r?\n\r?\n/.exec(out);
  return status === 0 || end === null ? null : { status, text: out.slice(end.index + end[0].length) };
};

const TOKEN_KEYS = ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"];
/** `glab` sends a token of the environment to whatever host it is asked for: it is only for the host it was set for. */
export const glabEnv = (host: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const own = (env.GITLAB_HOST ?? env.GL_HOST ?? "gitlab.com").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  return own === host ? env : Object.fromEntries(Object.entries(env).filter(([key]) => !TOKEN_KEYS.includes(key)));
};

export const glabClient =
  (bin: string, name: string, host: string): Client =>
  async (path, ask = {}) => {
    const r = await Effect.runPromise(
      runCli(
        bin,
        // Never the repository's folder: `glab` would read a configuration in there.
        homedir(),
        [
          "api",
          "--hostname",
          host,
          "--include",
          "--method",
          ask.method ?? "GET",
          ...(ask.body === undefined ? [] : ["--header", "Content-Type: application/json", "--input", "-"]),
          withQuery(path, ask.query),
        ],
        { ...glabEnv(host, cliEnv()), GLAB_NO_PROMPT: "1", GLAB_CHECK_UPDATE: "false", GLAB_SEND_TELEMETRY: "false", NO_COLOR: "1" },
        { maxOutput: MAX_OUTPUT, ...(ask.timeoutMs === undefined ? {} : { timeoutMs: ask.timeoutMs }), ...(ask.body === undefined ? {} : { stdin: JSON.stringify(ask.body) }) },
      ),
    );
    const got = parseIncluded(r.stdout);
    if (got !== null) return checked(name, { ...got, cut: !r.ok && r.failure === "overflow" } satisfies Answer, ask);
    if (!r.ok && /auth login|unauthenticated|no token|not authenticated|401/i.test(r.stderr)) throw new ForgeError("account", `Sign in to ${name} again`);
    throw new ForgeError("offline", `${name} does not answer`);
  };

/** `glab`'s client for a host; null without `glab`. */
export const glabFor = async (name: string, host: string): Promise<Client | null> => {
  const bin = await resolveGlab();
  return bin === null ? null : glabClient(bin, name, host);
};

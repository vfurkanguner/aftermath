import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { listGithubRepos } from "./github-repos.js";

const before = process.env.AFTERMATH_TEST_GH_BIN;
const dirs: string[] = [];
afterEach(() => {
  if (before === undefined) delete process.env.AFTERMATH_TEST_GH_BIN;
  else process.env.AFTERMATH_TEST_GH_BIN = before;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A stand-in for gh: `script` answers, with the API path in `$2`. */
const gh = (script: string): void => {
  const dir = mkdtempSync(join(tmpdir(), "gh-repos-"));
  dirs.push(dir);
  const bin = join(dir, "gh");
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
  process.env.AFTERMATH_TEST_GH_BIN = bin;
};
const list = () => Effect.runPromise(listGithubRepos);
const FULL_PAGE = `i=0; while [ $i -lt 100 ]; do printf 'ada/r%s\\ttrue\\t2026-12-01T00:00:00Z\\n' $i; i=$((i+1)); done`;

describe("listGithubRepos", () => {
  it("reads every page, with who may see each", async () => {
    gh(`case "$2" in *page=1) ${FULL_PAGE} ;; *) printf 'acme/web\\tfalse\\t\\n' ;; esac`);
    const got = await list();
    expect(got.state).toBe("ok");
    expect(got.repos).toHaveLength(101);
    expect(got.repos[0]).toEqual({ name: "ada/r0", private: true, pushedAt: "2026-12-01T00:00:00Z" });
    expect(got.repos[100]).toEqual({ name: "acme/web", private: false, pushedAt: null });
  });

  it("keeps the first pages when a later one fails", async () => {
    gh(`case "$2" in *page=1) ${FULL_PAGE} ;; *) exit 1 ;; esac`);
    expect(await list()).toMatchObject({ state: "ok", repos: { length: 100 } });
  });

  it("says why there is no list", async () => {
    gh("echo 'To get started with GitHub CLI, please run:  gh auth login' >&2; exit 4");
    expect(await list()).toEqual({ state: "no-auth", repos: [] });
    gh("echo 'HTTP 500' >&2; exit 1");
    expect(await list()).toEqual({ state: "error", repos: [] });
    process.env.AFTERMATH_TEST_GH_BIN = "/nonexistent/gh";
    expect(await list()).toEqual({ state: "no-gh", repos: [] });
  });
});

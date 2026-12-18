import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pluginRepoSourceProblem } from "@aftermath/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { cliFailureText, knownMarketplaces, marketplaceAddArgs, runPluginCli } from "./plugin-repo.js";

/** Plugins' "Add from a repo" (P8c): the source check, the CLI run and what it added. */

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "plugin-repo-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("pluginRepoSourceProblem", () => {
  it("takes owner/repo, https git URLs and git@ addresses", () => {
    for (const ok of ["anthropics/claude-plugins", "acme/design-kit.git", "https://github.com/acme/kit.git", "https://git.example.com:8443/team/kit#main", "git@github.com:acme/kit.git"]) {
      expect(pluginRepoSourceProblem(ok)).toBeNull();
    }
  });
  it("refuses flags, shells, credentials, local paths and other schemes", () => {
    for (const bad of ["", "-x", "--help", "acme/kit; rm -rf ~", "acme/kit $(id)", "https://user:pw@github.com/a/b", "file:///etc", "/tmp/repo", "../repo", "http://github.com/a/b", "a/b/c d", "ext::sh -c id"]) {
      expect(pluginRepoSourceProblem(bad)).not.toBeNull();
    }
  });
});

describe("the CLI run", () => {
  it("passes the source as one argument after fixed words", () => {
    expect(marketplaceAddArgs("acme/kit")).toEqual(["plugin", "marketplace", "add", "acme/kit"]);
  });

  it("reports success, and a failure in the CLI's own words", async () => {
    const ok = join(root, "ok.sh");
    await writeFile(ok, "#!/bin/sh\nexit 0\n");
    const bad = join(root, "bad.sh");
    await writeFile(bad, "#!/bin/sh\necho 'Cloning…'\necho 'Error: repository not found' >&2\nexit 1\n");
    await chmod(ok, 0o755);
    await chmod(bad, 0o755);
    expect(await runPluginCli({ file: ok, args: [], env: {} })).toEqual({ ok: true });
    expect(await runPluginCli({ file: bad, args: [], env: {} })).toEqual({ ok: false, message: "Error: repository not found" });
    expect((await runPluginCli({ file: join(root, "missing"), args: [], env: {} })).ok).toBe(false);
  });

  it("finds the CLI's last meaningful line", () => {
    expect(cliFailureText("", "")).toBe("Claude Code could not add that repository.");
    expect(cliFailureText("\u001b[31mfailed to clone\u001b[0m\n", "")).toBe("failed to clone");
  });

  it("reads the known marketplaces, none when the file is missing", async () => {
    expect([...(await knownMarketplaces(root))]).toEqual([]);
    await mkdir(join(root, "plugins"), { recursive: true });
    await writeFile(join(root, "plugins", "known_marketplaces.json"), JSON.stringify({ team: {}, kit: {} }));
    expect([...(await knownMarketplaces(root))].sort()).toEqual(["kit", "team"]);
  });
});

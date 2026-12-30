import { describe, expect, it } from "vite-plus/test";
import { matchRepos, repoToClone } from "./clone-form";

const repo = (name: string) => ({ name, private: false, pushedAt: null });
const REPOS = [repo("ada/api-gateway"), repo("ada/api"), repo("acme/web")];
const pick = (q: string) => repoToClone(matchRepos(REPOS, q), q);

describe("the repositories to clone", () => {
  it("match every word, in any case", () => {
    expect(matchRepos(REPOS, "").length).toBe(3);
    expect(matchRepos(REPOS, "ADA gate").map((r) => r.name)).toEqual(["ada/api-gateway"]);
  });

  it("Enter takes the one named in full, else the first listed, else the text", () => {
    expect(pick("")).toBe("");
    expect(pick("ada/api")).toBe("ada/api");
    expect(pick("api")).toBe("ada/api-gateway");
    // Someone else's, whose name one of the listed ones begins with.
    expect(pick("acme/we")).toBe("acme/we");
    expect(pick(" https://github.com/other/thing ")).toBe("https://github.com/other/thing");
  });
});

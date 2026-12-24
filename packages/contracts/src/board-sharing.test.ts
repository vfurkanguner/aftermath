import { expect, test } from "vite-plus/test";
import { boardJoinTitle, remoteKey } from "./board-sharing.js";

test("every clone URL of one repository gives one key", () => {
  for (const url of [
    "git@github.com:acme/app.git",
    "git@github.com:Acme/App",
    "github.com:acme/app.git/",
    "https://github.com/acme/app",
    "https://github.com/acme/app.git",
    "https://user:token@github.com/acme/app.git",
    "http://GitHub.com/acme/app/",
    "ssh://git@github.com/acme/app.git",
    "ssh://git@github.com:22/acme/app.git",
    "git+ssh://git@github.com/acme/app",
    "git://github.com/acme/app.git",
    "  https://github.com/acme/app  ",
  ]) {
    expect(remoteKey(url), url).toBe("github.com/acme/app");
  }
});

test("nested paths keep every segment", () => {
  expect(remoteKey("git@gitlab.com:acme/platform/app.git")).toBe("gitlab.com/acme/platform/app");
  expect(remoteKey("https://dev.azure.com/acme/proj/_git/app")).toBe("dev.azure.com/acme/proj/_git/app");
});

test("anything that names no hosted repository has no key", () => {
  for (const url of ["", "/Users/me/app", "../app", "file:///Users/me/app.git", "C:\\repos\\app", "https://github.com", "https://github.com/", "ext::ssh -o x host", "git@github.com:", "https://github.com/acme/a b"]) {
    expect(remoteKey(url), url).toBeNull();
  }
});

test("the banner title names the organization", () => {
  expect(boardJoinTitle("Acme")).toBe("Acme shares a project for this repo");
});

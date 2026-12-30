import { expect, test } from "vite-plus/test";
import { forgeLogo, tokenPage } from "./connect-forge";

test("the page that makes a token is at the typed server", () => {
  expect(tokenPage("gitlab", "")).toBe("https://gitlab.com/-/user_settings/personal_access_tokens?name=Aftermath&scopes=api");
  expect(tokenPage("gitlab", "git.acme.com/")).toBe("https://git.acme.com/-/user_settings/personal_access_tokens?name=Aftermath&scopes=api");
  expect(tokenPage("gitea", "http://192.168.1.4:3000/git/")).toBe("http://192.168.1.4:3000/git/user/settings/applications");
  // Never another scheme, nor what is not an address.
  for (const typed of ["not an address", "javascript:alert(1)"]) expect(tokenPage("gitea", typed)).toMatch(/^https:\/\//);
  expect(tokenPage("bitbucket", "x")).toMatch(/^https:\/\/id\.atlassian\.com\//);
});

test("a place has its own logo, else its kind's", () => {
  expect([forgeLogo("gitea", "Codeberg"), forgeLogo("gitea", "Forgejo"), forgeLogo("gitea", "Gitea"), forgeLogo("gitlab"), forgeLogo("github")]).toEqual(["codeberg", "forgejo", "gitea", "gitlab", "github"]);
});

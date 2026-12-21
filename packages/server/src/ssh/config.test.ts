import { describe, expect, test } from "vite-plus/test";
import { globMatch, hostMatches, parseKnownHosts, parseSshConfig, type SshConfigFs, sshWords } from "./config.js";

const HOME = "/home/me";

/** An in-memory file system: path → text; directories are listed from the paths. */
const memFs = (files: Record<string, string>): SshConfigFs => ({
  read: (p) => files[p],
  list: (dir) =>
    Object.keys(files)
      .filter((p) => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes("/"))
      .map((p) => p.slice(dir.length + 1)),
});

describe("~/.ssh/config", () => {
  test("concrete aliases with HostName, User, Port, ProxyJump and IdentityFile paths; wildcards are not hosts", () => {
    const fs = memFs({
      [`${HOME}/.ssh/config`]: `
# a comment
Host build
  HostName build.internal.example
  User ci
  Port 2222
  ProxyJump bastion
  IdentityFile ~/.ssh/id_build

Host bastion
  HostName bastion.example.com
  User jump

Host *.example *
  User fallback
  IdentityFile ~/.ssh/id_default
`,
    });
    const { hosts } = parseSshConfig({ home: HOME, fs });
    expect(hosts.map((h) => h.alias)).toEqual(["build", "bastion"]);
    expect(hosts[0]).toEqual({
      alias: "build",
      hostName: "build.internal.example",
      user: "ci",
      port: 2222,
      proxyJump: "bastion",
      identityFiles: ["~/.ssh/id_build", "~/.ssh/id_default"],
    });
    // The first value wins: the wildcard's User does not override `jump`.
    expect(hosts[1]).toMatchObject({ user: "jump", proxyJump: null, port: null, identityFiles: ["~/.ssh/id_default"] });
  });

  test("Include inside a Host block applies only to that block's hosts; inside a Match it is skipped", () => {
    const fs = memFs({
      [`${HOME}/.ssh/config`]: "Host work\n  Include work.conf\n  HostName work.example\nMatch exec true\n  Include matched.conf\nHost other\n  HostName other.example\n",
      [`${HOME}/.ssh/work.conf`]: "User alice\nHost work\n  Port 2200\nHost hidden\n  User nobody\n",
      [`${HOME}/.ssh/matched.conf`]: "User mallory\nHost fromMatch\n",
    });
    const { hosts } = parseSshConfig({ home: HOME, fs });
    expect(hosts.map((h) => h.alias)).toEqual(["work", "other"]);
    expect(hosts.find((h) => h.alias === "work")).toMatchObject({ user: "alice", port: 2200, hostName: "work.example" });
    // The included file's leading User does not leak to every host.
    expect(hosts.find((h) => h.alias === "other")).toMatchObject({ user: null, hostName: "other.example" });
  });

  test("Include: relative to ~/.ssh, globs sorted, read in place; a missing file is fine", () => {
    const fs = memFs({
      [`${HOME}/.ssh/config`]: "Include config.d/*.conf\nInclude ~/.ssh/missing\nHost top\n  HostName top.example\n",
      [`${HOME}/.ssh/config.d/b.conf`]: "Host bee\n  User b\n",
      [`${HOME}/.ssh/config.d/a.conf`]: "Host ay\n  HostName a.example\n  ProxyJump top\n",
      [`${HOME}/.ssh/config.d/notes.txt`]: "Host ignored\n",
    });
    const { hosts, problems } = parseSshConfig({ home: HOME, fs });
    expect(hosts.map((h) => h.alias)).toEqual(["ay", "bee", "top"]);
    expect(hosts.find((h) => h.alias === "ay")).toMatchObject({ hostName: "a.example", proxyJump: "top" });
    expect(problems).toEqual([]);
  });

  test("Match blocks are skipped until the next Host", () => {
    const fs = memFs({ [`${HOME}/.ssh/config`]: "Match host x exec true\n  User matched\nHost real\n  HostName r\n" });
    expect(parseSshConfig({ home: HOME, fs }).hosts).toEqual([{ alias: "real", hostName: "r", user: null, port: null, proxyJump: null, identityFiles: [] }]);
  });

  test("Key=value, case-insensitive keywords, quotes, several aliases on one line, negation, ProxyJump none", () => {
    const fs = memFs({
      [`${HOME}/.ssh/config`]: 'HOST one two !three\n  hostname="my host"\n  PROXYJUMP none\nHost three\nHost * !two\n  User notTwo\n',
    });
    const { hosts } = parseSshConfig({ home: HOME, fs });
    expect(hosts.map((h) => h.alias)).toEqual(["one", "two", "three"]);
    expect(hosts[0]).toMatchObject({ hostName: "my host", proxyJump: null, user: "notTwo" });
    expect(hosts[1]).toMatchObject({ hostName: "my host", user: null });
    // `three` is negated in the first block: its HostName does not apply.
    expect(hosts[2]).toMatchObject({ hostName: null, user: "notTwo" });
  });

  test("no config at all: no hosts, no problem", () => {
    expect(parseSshConfig({ home: HOME, fs: memFs({}) })).toEqual({ hosts: [], problems: [] });
  });

  test("an Include loop stops at ssh's depth and says so", () => {
    const fs = memFs({ [`${HOME}/.ssh/config`]: "Include config\nHost x\n" });
    const r = parseSshConfig({ home: HOME, fs });
    expect(r.hosts.map((h) => h.alias)).toEqual(["x"]);
    expect(r.problems.length).toBeGreaterThan(0);
  });

  test("words, globs and host matching", () => {
    expect(sshWords('a "b c" d')).toEqual(["a", "b c", "d"]);
    expect(globMatch("*.example", "x.example")).toBe(true);
    expect(globMatch("h?st", "host")).toBe(true);
    expect(hostMatches(["*", "!secret"], "secret")).toBe(false);
  });
});

describe("~/.ssh/known_hosts", () => {
  test("plain names listed once; hashed counted; IPs, patterns and markers skipped; [host]:port keeps its port", () => {
    const text = [
      "gitbox.example,10.0.0.4 ssh-ed25519 AAAA",
      "gitbox.example ecdsa-sha2-nistp256 AAAA",
      "|1|abc=|def= ssh-ed25519 AAAA",
      "|1|ghi=|jkl= ssh-rsa AAAA",
      "[dev.example]:2200 ssh-ed25519 AAAA",
      "*.corp ssh-ed25519 AAAA",
      "@cert-authority *.corp ssh-ed25519 AAAA",
      "@revoked old.example ssh-rsa AAAA",
      "192.168.1.9 ssh-ed25519 AAAA",
      "# comment",
    ].join("\n");
    expect(parseKnownHosts(text)).toEqual({
      names: [
        { host: "gitbox.example", port: null },
        { host: "dev.example", port: 2200 },
      ],
      hashed: 2,
    });
  });
});

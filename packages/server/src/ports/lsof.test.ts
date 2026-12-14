import { describe, expect, it } from "vite-plus/test";
import type { PortWorkspace } from "@aftermath/contracts";
import { attribute, parseLsofCwd, parseLsofListen, portOf, toPorts, unescapeLsof, within, type WorkspaceRoot } from "./lsof.js";
import { makePortsReader } from "./ports-service.js";

const LISTEN = [
  "p501",
  "cnode",
  "f22",
  "n127.0.0.1:3000",
  "f23",
  "n[::1]:4799",
  "f24",
  "n[::1]:4799",
  "p77",
  "cSetappAgent",
  "f5",
  "n*:2432",
  "p90",
  "cmy\\x20server\\\\x",
  "f3",
  "n[fe80::1%lo0]:9277",
  "p91",
  "cno-port",
  "f3",
  "nsomething",
  "",
].join("\n");

describe("unescapeLsof", () => {
  it("undoes C escapes, \\xNN bytes (UTF-8 too) and ^X control bytes", () => {
    expect(unescapeLsof("plain")).toBe("plain");
    expect(unescapeLsof("a\\\\b")).toBe("a\\b");
    expect(unescapeLsof("tab\\there\\nline")).toBe("tab\there\nline");
    expect(unescapeLsof("my\\x20app")).toBe("my app");
    expect(unescapeLsof("/Users/me/\\xc3\\xa7al\\xc4\\xb1\\xc5\\x9fma")).toBe("/Users/me/çalışma");
    expect(unescapeLsof("bell^G")).toBe("bell\u0007");
    expect(unescapeLsof("trailing\\")).toBe("trailing\\");
  });
});

describe("portOf", () => {
  it("reads the port of IPv4, IPv6 and wildcard addresses", () => {
    expect(portOf("127.0.0.1:3000")).toBe(3000);
    expect(portOf("[::1]:4799")).toBe(4799);
    expect(portOf("*:8080")).toBe(8080);
    expect(portOf("[fe80::1%lo0]:9277")).toBe(9277);
    expect(portOf("nothing")).toBeNull();
    expect(portOf("*:0")).toBeNull();
    expect(portOf("*:70000")).toBeNull();
  });
});

describe("parseLsofListen", () => {
  it("one row per pid and address, with the process's (unescaped) name", () => {
    expect(parseLsofListen(LISTEN)).toEqual([
      { pid: 501, process: "node", address: "127.0.0.1:3000", port: 3000 },
      { pid: 501, process: "node", address: "[::1]:4799", port: 4799 },
      { pid: 77, process: "SetappAgent", address: "*:2432", port: 2432 },
      { pid: 90, process: "my server\\x", address: "[fe80::1%lo0]:9277", port: 9277 },
    ]);
  });

  it("is empty for empty or garbled output", () => {
    expect(parseLsofListen("")).toEqual([]);
    expect(parseLsofListen("n127.0.0.1:3000\nzz\n")).toEqual([]);
  });
});

describe("parseLsofCwd", () => {
  it("maps each pid to its cwd, unescaped", () => {
    const cwds = parseLsofCwd("p501\nfcwd\nn/Users/me/My\\x20App\np77\nfcwd\nn/\n");
    expect(cwds.get(501)).toBe("/Users/me/My App");
    expect(cwds.get(77)).toBe("/");
  });
});

const ws = (key: string, root: string): PortWorkspace => ({ key, projectId: "p1", worktreeId: key.startsWith("worktree:") ? key.slice(9) : null, label: key, root });
const ROOTS: WorkspaceRoot[] = [
  { workspace: ws("project:p1", "/Users/me/app"), paths: ["/Users/me/app"] },
  { workspace: ws("worktree:w1", "/Users/me/app/.aftermath/worktrees/card"), paths: ["/Users/me/app/.aftermath/worktrees/card"] },
  { workspace: ws("project:p2", "/var/folders/x/proj"), paths: ["/var/folders/x/proj", "/private/var/folders/x/proj"] },
];

describe("workspace attribution", () => {
  it("matches whole path segments only", () => {
    expect(within("/Users/me/app", "/Users/me/app")).toBe(true);
    expect(within("/Users/me/app/web", "/Users/me/app/")).toBe(true);
    expect(within("/Users/me/apple", "/Users/me/app")).toBe(false);
  });

  it("the deepest root wins; a real path matches; anything else is external", () => {
    expect(attribute("/Users/me/app/packages/web", ROOTS)?.key).toBe("project:p1");
    expect(attribute("/Users/me/app/.aftermath/worktrees/card/apps", ROOTS)?.key).toBe("worktree:w1");
    expect(attribute("/private/var/folders/x/proj", ROOTS)?.key).toBe("project:p2");
    expect(attribute("/Users/me/apple", ROOTS)).toBeNull();
    expect(attribute("/", ROOTS)).toBeNull();
    expect(attribute(null, ROOTS)).toBeNull();
  });

  it("toPorts joins the cwd and workspace and sorts by port", () => {
    const ports = toPorts(parseLsofListen(LISTEN), new Map([[501, "/Users/me/app/web"], [77, "/"]]), ROOTS);
    expect(ports.map((p) => [p.port, p.workspace?.key ?? null, p.cwd])).toEqual([
      [2432, null, "/"],
      [3000, "project:p1", "/Users/me/app/web"],
      [4799, "project:p1", "/Users/me/app/web"],
      [9277, null, null],
    ]);
  });
});

describe("makePortsReader", () => {
  it("shares one read between asks that arrive together and reuses it while fresh", async () => {
    let reads = 0;
    let t = 0;
    const read = makePortsReader({ read: async () => ({ listens: [], cwds: new Map([[++reads, "/"]]) }), freshMs: 1000, now: () => t });
    const [a, b] = await Promise.all([read(), read()]);
    expect(reads).toBe(1);
    expect(a).toBe(b);
    t = 500;
    await read();
    expect(reads).toBe(1);
    t = 1500;
    await read();
    expect(reads).toBe(2);
    await read(true);
    expect(reads).toBe(3);
  });
});

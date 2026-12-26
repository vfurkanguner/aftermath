import type { AgentEvent, SandboxPolicy, TurnContext } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { FakeAppServer } from "./fake-app-server.js";
import { configWidensHosts, HOST_LIMIT_CONFIG_MESSAGE, HOST_LIMIT_OFF_MESSAGE, hostLimitRulesMessage, hostLimitUnreadableMessage, rulesDirs } from "./host-limit.js";
import { makeCodexAdapter } from "./index.js";
import { blockedHostOfItem, permissionProfile } from "./map.js";

const BLOCKED = 'Network access to "gitlab.com" was blocked: domain is not on the allowlist for the current sandbox mode.';
const base: SandboxPolicy = { allowWrite: ["/repo"], denyWrite: [], denyRead: ["/home/.ssh"], allowRead: [] };

let root: string;
let cwd: string;
let home: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codex-hosts-"));
  cwd = join(root, "repo", "sub");
  home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const ctxOf = (over: Partial<TurnContext> = {}): TurnContext =>
  ({
    threadId: "t1",
    turnId: "turn-a",
    cwd,
    model: "default",
    input: { text: "go", attachments: [] },
    resumeSessionId: null,
    approve: () => Effect.succeed("allow" as const),
    isOutsideCwd: () => false,
    account: { id: "default", kind: "default", configDir: home },
    sandbox: { ...base, allowedHosts: ["registry.npmjs.org", "*.example.com"] },
    agentEnv: {},
    ...over,
  }) as unknown as TurnContext;

const blockedItem = { type: "commandExecution", id: "c1", command: "curl", status: "failed", exitCode: -1, aggregatedOutput: `ok\n\n${BLOCKED}` };
const serverOf = () => {
  const server = new FakeAppServer();
  return server.on("turn/start", () => {
    setTimeout(() => {
      server.notify("item/completed", { threadId: "codex-thread-1", turnId: "codex-turn-1", item: blockedItem });
      server.notify("turn/completed", { threadId: "codex-thread-1", turn: { id: "codex-turn-1", status: "completed" } });
    }, 5);
    return { turn: { id: "codex-turn-1", status: "inProgress" } };
  });
};
const run = async (server: FakeAppServer, ctx = ctxOf()) => {
  const exit = await Effect.runPromiseExit(Stream.runCollect(makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} }).startTurn(ctx)));
  return exit._tag === "Success" ? { events: Array.from(exit.value) as AgentEvent[], error: null } : { events: [], error: JSON.stringify(exit) };
};
const expectRefused = async (server: FakeAppServer, message: string, ctx = ctxOf()) => {
  const { error } = await run(server, ctx);
  expect(error).toContain(JSON.stringify(message).slice(1, -1));
  expect(error).toContain("sandbox-unavailable");
  expect(server.requests("turn/start")).toHaveLength(0);
  expect(server.closed).toBe(true);
};

describe("Codex: a project's allowed hosts", () => {
  test("off: the profile leaves the network open and nothing is checked", async () => {
    const profile = permissionProfile(base, false) as { permissions: { aftermath: { network: unknown } } };
    expect(profile.permissions.aftermath.network).toEqual({ enabled: true });
    expect(profile).not.toHaveProperty("features");
    const server = serverOf().on("config/read", () => ({ config: { features: { network_proxy: { domains: { "*": "allow" } } } } }));
    const { events } = await run(server, ctxOf({ sandbox: base }));
    expect(events.at(-1)).toEqual({ type: "turn-completed" });
    expect(events.some((e) => e.type === "network-blocked")).toBe(false);
    expect(server.requests("experimentalFeature/list")).toHaveLength(0);
  });

  test("on: only the listed hosts, with the filter turned on, and a blocked host is reported", async () => {
    const server = serverOf();
    const { events } = await run(server);
    expect(server.requests("thread/start")[0]?.params).toMatchObject({
      config: {
        features: { network_proxy: true },
        permissions: {
          aftermath: { network: { enabled: true, allow_local_binding: true, domains: { "registry.npmjs.org": "allow", "*.example.com": "allow" } } },
        },
      },
    });
    expect(server.requests("experimentalFeature/list")[0]?.params).toMatchObject({ threadId: "codex-thread-1" });
    expect(events).toContainEqual({ type: "network-blocked", hosts: ["gitlab.com"] });
  });

  test("an empty list still filters: nothing is reachable", () => {
    expect(permissionProfile({ ...base, allowedHosts: [] }, false)).toMatchObject({
      features: { network_proxy: true },
      permissions: { aftermath: { network: { domains: {} } } },
    });
  });

  test("refused when Codex does not report the filter as on, for a new or a resumed thread", async () => {
    for (const answer of [
      () => ({ data: [{ name: "network_proxy", enabled: false }], nextCursor: null }),
      () => ({ data: [], nextCursor: null }),
      () => ({}),
      () => {
        throw new Error("unknown method");
      },
    ]) {
      await expectRefused(serverOf().on("experimentalFeature/list", answer), HOST_LIMIT_OFF_MESSAGE);
      await expectRefused(serverOf().on("experimentalFeature/list", answer), HOST_LIMIT_OFF_MESSAGE, ctxOf({ resumeSessionId: "codex-thread-1" }));
    }
  });

  test("the filter is found on a later page of the features", async () => {
    const server = serverOf().on("experimentalFeature/list", (p) =>
      (p as { cursor: string | null }).cursor === null
        ? { data: [{ name: "other", enabled: false }], nextCursor: "2" }
        : { data: [{ name: "network_proxy", enabled: true }], nextCursor: null },
    );
    expect((await run(server)).events.at(-1)).toEqual({ type: "turn-completed" });
  });

  test("refused when the owner's Codex config has network settings of its own", async () => {
    const wide = { features: { network_proxy: { enabled: true, domains: { "*": "allow" } } } };
    await expectRefused(serverOf().on("config/read", () => ({ config: wide })), HOST_LIMIT_CONFIG_MESSAGE);
    expect(configWidensHosts({ permissions: { aftermath: { network: { domains: {} } } } })).toBe(true);
    for (const config of [{}, { features: null, permissions: null }, { features: { network_proxy: false } }, { features: { network_proxy: { enabled: true, domains: null } } }, { permissions: { mine: {} } }]) {
      expect(configWidensHosts(config)).toBe(false);
    }
    await expectRefused(
      serverOf().on("config/read", () => {
        throw new Error("no");
      }),
      HOST_LIMIT_OFF_MESSAGE,
    );
  });

  test("refused when a rules file has a network_rule: the account's, or the repository's", async () => {
    for (const dir of [join(home, "rules"), join(root, "repo", ".codex", "rules")]) {
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "default.rules");
      writeFileSync(file, 'prefix_rule(pattern=["ls"], decision="allow")\n# network_rule in a comment\n');
      expect((await run(serverOf())).error).toBeNull();
      writeFileSync(file, 'network_rule(host="gitlab.com", protocol="https", decision="allow")\n');
      await expectRefused(serverOf(), hostLimitRulesMessage(file));
      rmSync(dir, { recursive: true });
    }
    expect(rulesDirs("/a/b", "/h/.codex")).toEqual(["/h/.codex/rules", "/etc/codex/rules", "/a/b/.codex/rules", "/a/.codex/rules", "/.codex/rules"]);
  });

  test("refused when a rules file cannot be read", async () => {
    const file = join(home, "rules", "x.rules");
    mkdirSync(file, { recursive: true });
    chmodSync(file, 0o700);
    await expectRefused(serverOf(), hostLimitUnreadableMessage(file));
  });

  test("the rules are read again on the next turn of a kept session", async () => {
    const server = serverOf();
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} });
    const turn = (ctx: TurnContext) => Effect.runPromiseExit(Stream.runCollect(adapter.startTurn(ctx)));
    expect((await turn(ctxOf()))._tag).toBe("Success");
    mkdirSync(join(home, "rules"));
    writeFileSync(join(home, "rules", "a.rules"), 'network_rule(host="x.com", protocol="https", decision="allow")\n');
    expect((await turn(ctxOf({ turnId: "turn-b", resumeSessionId: "codex-thread-1" })))._tag).toBe("Failure");
    expect(server.requests("turn/start")).toHaveLength(1);
  });

  test("only a command Codex itself stopped names a blocked host", () => {
    expect(blockedHostOfItem(blockedItem)).toBe("gitlab.com");
    for (const over of [
      { status: "completed", exitCode: 0 },
      { exitCode: 1 },
      { aggregatedOutput: `${BLOCKED}\nmore output` },
      { aggregatedOutput: 'Network access to "127.0.0.1" was blocked: local/private network addresses are blocked by the sandbox policy.' },
      { aggregatedOutput: 'Network access to "not a host" was blocked: domain is not on the allowlist' },
      { type: "fileChange" },
    ]) {
      expect(blockedHostOfItem({ ...blockedItem, ...over })).toBeNull();
    }
  });
});

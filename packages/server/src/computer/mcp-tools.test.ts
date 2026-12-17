import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPUTER_SERVER_NAME, type TurnToolServer } from "@aftermath/contracts";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vite-plus/test";
import { auditComputer, computerState, grantComputerApps, grantedTier, revokeComputerApp, revokeComputerChat, resetComputerUse, setComputerAuditFile, setComputerEnabled } from "./grants.js";
import { type ComputerHelper, HANDSHAKE_PREFIX, handshakeReply, type HelperAnswer, makeComputerHelper, resumeComputer, stopComputer, stopComputerApp } from "./helper.js";
import { COMPUTER_TOOL_COPY, type ComputerToolsTurn, computerToolsProvider } from "./mcp-tools.js";

const TURN: ComputerToolsTurn = { threadId: "t1", caller: "local", cardTurn: false, unattended: false, sandboxed: false };

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "computer-tools-"));
});
afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  resetComputerUse();
  resumeComputer(TURN.threadId);
});

/** A helper that answers `reply` and records each request. */
const fakeHelper = (reply: (req: Readonly<Record<string, unknown>>) => HelperAnswer = () => ({ ok: true })) => {
  const got: Array<Readonly<Record<string, unknown>>> = [];
  const helper: ComputerHelper = {
    run: async (_threadId, req) => {
      got.push(req);
      return reply(req);
    },
  };
  return { helper, got };
};

const toolsFor = (helper: ComputerHelper, enabled = true, turn: ComputerToolsTurn = TURN) => computerToolsProvider({ helper, enabled: () => enabled })(turn);

const call = (servers: ReadonlyArray<TurnToolServer>, name: string, input: Record<string, unknown> = {}) => {
  const tool = servers[0]?.tools.find((t) => t.name === name);
  if (tool === undefined) throw new Error(`no ${name}`);
  return Effect.runPromise(tool.call(input));
};

describe("computerToolsProvider", () => {
  test("owner chats only, while the setting is on", () => {
    const { helper } = fakeHelper();
    expect(toolsFor(helper).map((s) => s.name)).toEqual([COMPUTER_SERVER_NAME]);
    expect(toolsFor(helper, false)).toHaveLength(0);
    expect(toolsFor(helper, true, { ...TURN, cardTurn: true })).toHaveLength(0);
    expect(toolsFor(helper, true, { ...TURN, unattended: true })).toHaveLength(0);
    expect(toolsFor(helper, true, { ...TURN, caller: "remote-non-owner" })).toHaveLength(0);
    expect(toolsFor(helper, true, { ...TURN, caller: "remote-owner" })).toHaveLength(1);
    // Review: a sandboxed chat never gets them (Finder would run what its agent wrote, unsandboxed).
    expect(toolsFor(helper, true, { ...TURN, sandboxed: true })).toHaveLength(0);
  });
});

describe("refusals", () => {
  test("an app not granted to this chat (another chat's grant does not count)", async () => {
    const { helper, got } = fakeHelper();
    grantComputerApps("other-chat", ["com.linear"]);
    const r = await call(toolsFor(helper), "computer_screenshot", { app: "com.linear" });
    expect(r).toEqual({ text: COMPUTER_TOOL_COPY.notGranted("com.linear"), isError: true });
    expect(got).toHaveLength(0);
  });
  test("a browser is read-only, a terminal click-only", async () => {
    const { helper, got } = fakeHelper();
    grantComputerApps(TURN.threadId, ["com.apple.Safari", "com.apple.Terminal"]);
    const tools = toolsFor(helper);
    const click = await call(tools, "computer_click", { app: "com.apple.Safari", window: 7, x: 10, y: 10 });
    expect(click.isError).toBe(true);
    expect(click.text).toContain("browser_open");
    expect((await call(tools, "computer_type", { app: "com.apple.Terminal", text: "rm -rf ~" })).text).toBe(COMPUTER_TOOL_COPY.tier("com.apple.Terminal", "click", "type"));
    expect((await call(tools, "computer_key", { app: "com.apple.Terminal", key: "return" })).isError).toBe(true);
    expect((await call(tools, "computer_menu", { app: "com.apple.Terminal", path: "Shell > New Window" })).isError).toBe(true);
    // Review: a right-click opens a context menu (Paste a command the agent put on the clipboard): refused.
    expect((await call(tools, "computer_click", { app: "com.apple.Terminal", window: 7, x: 10, y: 10, button: "right" })).text).toBe(
      COMPUTER_TOOL_COPY.tier("com.apple.Terminal", "click", "right-click"),
    );
    expect(got).toHaveLength(0);
    // What the tier allows goes through.
    expect((await call(tools, "computer_click", { app: "com.apple.Terminal", window: 7, x: 10, y: 10 })).isError).toBe(false);
    expect((await call(tools, "computer_screenshot", { app: "com.apple.Safari" })).isError).toBe(false);
    expect(got.map((r) => [r["op"], r["bundleId"]])).toEqual([
      ["click", "com.apple.Terminal"],
      ["screenshot", "com.apple.Safari"],
    ]);
  });
  test("never-granted apps, bad ids, and the switch turned off mid-turn", async () => {
    const { helper } = fakeHelper();
    const tools = toolsFor(helper);
    expect((await call(tools, "computer_screenshot", { app: "co.getaftermath" })).text).toBe(COMPUTER_TOOL_COPY.never("co.getaftermath"));
    expect((await call(tools, "computer_screenshot", { app: "../etc" })).text).toBe(COMPUTER_TOOL_COPY.badApp);
    let on = true;
    const live = computerToolsProvider({ helper, enabled: () => on })(TURN);
    grantComputerApps(TURN.threadId, ["com.linear"]);
    on = false;
    expect((await call(live, "computer_screenshot", { app: "com.linear" })).text).toBe(COMPUTER_TOOL_COPY.off);
  });
  test("a click on a link, and missing macOS permissions, say what to do", async () => {
    grantComputerApps(TURN.threadId, ["com.linear"]);
    const link = fakeHelper(() => ({ ok: false, error: "link" }));
    expect((await call(toolsFor(link.helper), "computer_click", { app: "com.linear", window: 1, x: 5, y: 5 })).text).toBe(COMPUTER_TOOL_COPY.link);
    // A spot (or focus) Accessibility cannot describe, e.g. an Electron page not exposed yet, is refused too.
    const unchecked = fakeHelper(() => ({ ok: false, error: "unchecked" }));
    expect((await call(toolsFor(unchecked.helper), "computer_key", { app: "com.linear", key: "return" })).text).toBe(COMPUTER_TOOL_COPY.unchecked);
    const screen = fakeHelper(() => ({ ok: false, error: "screen-recording" }));
    expect((await call(toolsFor(screen.helper), "computer_screenshot", { app: "com.linear" })).text).toContain("Screen & System Audio Recording");
    const ax = fakeHelper(() => ({ ok: false, error: "accessibility" }));
    expect((await call(toolsFor(ax.helper), "computer_type", { app: "com.linear", text: "hi" })).text).toContain("Privacy & Security › Accessibility");
  });
  test("typed text cannot hold Tab or Return (they would reach a link past the focus check)", async () => {
    grantComputerApps(TURN.threadId, ["com.linear"]);
    const { helper, got } = fakeHelper();
    for (const text of ["\t\t\n", "a\nb", "a\r", "x\u2028y"]) {
      expect((await call(toolsFor(helper), "computer_type", { app: "com.linear", text })).text).toBe(COMPUTER_TOOL_COPY.typeControlChars);
    }
    expect(got).toHaveLength(0);
    expect((await call(toolsFor(helper), "computer_type", { app: "com.linear", text: "plain words" })).isError).toBe(false);
  });
  test("a helper not on its own macOS account refuses, and the agent is told so", async () => {
    grantComputerApps(TURN.threadId, ["com.linear"]);
    const { helper } = fakeHelper(() => ({ ok: false, error: "identity" }));
    expect((await call(toolsFor(helper), "computer_screenshot", { app: "com.linear" })).text).toBe(COMPUTER_TOOL_COPY.identity);
    // The app refused its caller (it serves only this server): nothing was done, the same answer.
    const caller = fakeHelper(() => ({ ok: false, error: "caller" }));
    expect((await call(toolsFor(caller.helper), "computer_screenshot", { app: "com.linear" })).text).toBe(COMPUTER_TOOL_COPY.identity);
  });
  test("a grant revoked while the helper ran: its result is not handed over", async () => {
    grantComputerApps(TURN.threadId, ["com.linear"]);
    const { helper } = fakeHelper(() => {
      revokeComputerApp(TURN.threadId, "com.linear");
      return { ok: true, png: "AAAA", windowId: 1 };
    });
    const r = await call(toolsFor(helper), "computer_screenshot", { app: "com.linear" });
    expect(r).toEqual({ text: COMPUTER_TOOL_COPY.notGranted("com.linear"), isError: true });
  });
  test("computer_request_access never grants: it reports what the owner granted", async () => {
    const { helper } = fakeHelper();
    const tools = toolsFor(helper);
    const none = await call(tools, "computer_request_access", { apps: "com.linear", reason: "tour" });
    expect(none.isError).toBe(true);
    expect(computerState().grants).toEqual([]);
    grantComputerApps(TURN.threadId, ["com.linear"]);
    const some = await call(tools, "computer_request_access", { apps: "com.linear,com.apple.Safari", reason: "tour" });
    expect(some.isError).toBe(false);
    expect(some.text).toContain('com.linear: granted "full"');
    expect(some.text).toContain("com.apple.Safari: not granted");
  });
});

describe("right-click and script runners (review)", () => {
  test("a full-tier app may right-click; the helper gets a right-button click", async () => {
    grantComputerApps(TURN.threadId, ["com.linear"]);
    const { helper, got } = fakeHelper();
    expect((await call(toolsFor(helper), "computer_click", { app: "com.linear", window: 1, x: 300, y: 300, button: "right" })).isError).toBe(false);
    expect(got).toEqual([expect.objectContaining({ op: "click", button: "right", bundleId: "com.linear" })]);
  });
  test("Script Editor is read-only: no click reaches its Run button", async () => {
    grantComputerApps(TURN.threadId, ["com.apple.ScriptEditor2"]);
    const { helper, got } = fakeHelper();
    expect((await call(toolsFor(helper), "computer_click", { app: "com.apple.ScriptEditor2", window: 1, x: 40, y: 20 })).isError).toBe(true);
    expect(got).toHaveLength(0);
    expect((await call(toolsFor(helper), "computer_screenshot", { app: "com.apple.ScriptEditor2" })).isError).toBe(false);
  });
});

describe("grants end", () => {
  test("when the switch goes off (and none are made while off); turning it on again revives nothing", () => {
    grantComputerApps("a", ["com.linear"]);
    grantComputerApps("b", ["com.apple.Safari"]);
    setComputerEnabled(false);
    expect(computerState().grants).toEqual([]);
    expect(grantComputerApps("a", ["com.linear"])).toEqual([]);
    setComputerEnabled(true);
    expect(grantedTier("a", "com.linear")).toBeUndefined();
  });
  test("when the chat is deleted, for that chat only", () => {
    grantComputerApps("a", ["com.linear"]);
    grantComputerApps("b", ["com.linear"]);
    revokeComputerChat("a");
    expect(computerState().grants.map((g) => g.threadId)).toEqual(["b"]);
  });
});

describe("screenshots and the audit", () => {
  test("a screenshot comes back as an image, and every action is audited without typed text", async () => {
    const file = join(dir, "audit.log");
    setComputerAuditFile(file);
    grantComputerApps(TURN.threadId, ["com.linear"]);
    const { helper } = fakeHelper((req) =>
      req["op"] === "screenshot" ? { ok: true, png: "iVBOR", windowId: 42, width: 800, height: 600, windows: [{ id: 42, title: "Inbox", width: 800, height: 600 }] } : { ok: true },
    );
    const tools = toolsFor(helper);
    const shot = await call(tools, "computer_screenshot", { app: "com.linear" });
    expect(shot.image).toEqual({ data: "iVBOR", mimeType: "image/png" });
    expect(shot.text).toContain('window 42: "Inbox"');
    await call(tools, "computer_type", { app: "com.linear", text: "secret password" });
    await call(tools, "computer_click", { app: "com.apple.Safari", window: 1, x: 1, y: 1 });
    const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => [l["bundleId"], l["action"], l["ok"]])).toEqual([
      ["com.linear", "screenshot", true],
      ["com.linear", "type", true],
      ["com.apple.Safari", "click", false],
    ]);
    expect(lines.every((l) => typeof l["at"] === "string" && l["threadId"] === TURN.threadId)).toBe(true);
    expect(JSON.stringify(lines)).not.toContain("secret");
    // Settings reads the newest first.
    expect(computerState().audit[0]?.action).toBe("click");
    auditComputer({ threadId: "t", bundleId: "x.y", action: "click", ok: true });
  });
});

describe("the audit file at start", () => {
  test("only its end is read back, and a file grown too large is set aside", () => {
    const file = join(dir, "big-audit.log");
    const line = (i: number) => JSON.stringify({ at: new Date(i * 1000).toISOString(), threadId: "t", bundleId: "com.linear", action: "click", ok: true, detail: "x".repeat(200) });
    // About 6 MB: past the rotation size.
    writeFileSync(file, Array.from({ length: 24_000 }, (_, i) => line(i)).join("\n") + "\n");
    setComputerAuditFile(file);
    expect(computerState().audit[0]?.at).toBe(new Date(23_999 * 1000).toISOString());
    expect(existsSync(`${file}.1`)).toBe(true);
    expect(existsSync(file)).toBe(false);
    auditComputer({ threadId: "t", bundleId: "com.linear", action: "click", ok: true });
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(1);
    setComputerAuditFile(undefined);
  });
});

describe("Revoke", () => {
  test("ends that app's running action at once; the chat's other apps keep running", async () => {
    const slow = join(dir, "slow-revoke-helper.sh");
    writeFileSync(slow, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(slow, 0o755);
    const helper = makeComputerHelper(() => slow, 25_000);
    const started = Date.now();
    const onLinear = helper.run(TURN.threadId, { op: "click", bundleId: "com.linear" });
    const onOther = helper.run(TURN.threadId, { op: "click", bundleId: "com.example.other" });
    setTimeout(() => stopComputerApp(TURN.threadId, "COM.LINEAR"), 100);
    expect(await onLinear).toEqual({ ok: false, error: "revoked" });
    expect(Date.now() - started).toBeLessThan(5_000);
    // Not halted: the other app's action is still running until Stop.
    stopComputer(TURN.threadId);
    expect(await onOther).toEqual({ ok: false, error: "stopped" });
    resumeComputer(TURN.threadId);
  });
});

describe("Stop", () => {
  test("kills the chat's running helper at once, and refuses until the next turn", async () => {
    // A helper that never answers on its own.
    const slow = join(dir, "slow-helper.sh");
    writeFileSync(slow, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(slow, 0o755);
    const helper = makeComputerHelper(() => slow, 25_000);
    const started = Date.now();
    const pending = helper.run(TURN.threadId, { op: "screenshot" });
    setTimeout(() => stopComputer(TURN.threadId), 100);
    expect(await pending).toEqual({ ok: false, error: "stopped" });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await helper.run(TURN.threadId, { op: "screenshot" })).toEqual({ ok: false, error: "stopped" });
    resumeComputer(TURN.threadId);
    // The launcher's worker (its own child, same process group) dies with it.
    const pidFile = join(dir, "worker.pid");
    const launcher = join(dir, "launcher.sh");
    // Written whole (a temp file renamed in place), so it is never read before the pid is in it.
    writeFileSync(launcher, `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}.tmp"\nmv "${pidFile}.tmp" "${pidFile}"\nwait\n`);
    chmodSync(launcher, 0o755);
    const pending2 = makeComputerHelper(() => launcher, 25_000).run(TURN.threadId, { op: "screenshot" });
    // Under the full suite's load the launcher can take seconds to start (merge check): up to 15 s.
    for (let i = 0; i < 300 && !existsSync(pidFile); i += 1) await new Promise((r) => setTimeout(r, 50));
    const worker = Number(readFileSync(pidFile, "utf8").trim());
    stopComputer(TURN.threadId);
    expect(await pending2).toEqual({ ok: false, error: "stopped" });
    await new Promise((r) => setTimeout(r, 200));
    expect(() => process.kill(worker, 0), "the worker is gone").toThrow();
    // The next turn's tools: calls run again.
    grantComputerApps(TURN.threadId, ["com.linear"]);
    toolsFor(fakeHelper().helper);
    const fast = join(dir, "fast-helper.sh");
    writeFileSync(fast, '#!/bin/sh\ncat >/dev/null\necho \'{"ok":true,"apps":[]}\'\n');
    chmodSync(fast, 0o755);
    expect(await makeComputerHelper(() => fast).run(TURN.threadId, { op: "apps" })).toEqual({ ok: true, apps: [] });
  }, 30_000);
});

describe("the handshake (review round 5)", () => {
  const FAKE = join(import.meta.dirname, "../../../../e2e/fixtures/computer/fake-helper.mjs");
  test("the server hands the request only to the child it started, on its own socket", () => {
    const req = { op: "apps" };
    expect(handshakeReply(`${HANDSHAKE_PREFIX} HELLO 42`, 42, req)).toBe(`${HANDSHAKE_PREFIX} REQUEST 42 {"op":"apps"}\n`);
    expect(handshakeReply(`${HANDSHAKE_PREFIX} HELLO 43`, 42, req)).toBeNull();
    expect(handshakeReply(`${HANDSHAKE_PREFIX} HELLO 42 extra`, 42, req)).toBeNull();
    expect(handshakeReply(`{"jsonrpc":"2.0"}`, 42, req)).toBeNull();
    expect(handshakeReply(`${HANDSHAKE_PREFIX} HELLO 42`, undefined, req)).toBeNull();
  });
  test("a request reaches the app through the handshake (never stdin)", async () => {
    const answer = await makeComputerHelper(() => FAKE).run(TURN.threadId, { op: "apps" });
    expect(answer.ok).toBe(true);
  });
  test("the app started some other way (exec with fd 3 on another server pipe) gets no request", async () => {
    // As an MCP server from a repo's .mcp.json would: `sh -c 'exec app 3<&1'` under this server.
    const wrapper = join(dir, "exec-wrapper.sh");
    writeFileSync(wrapper, `#!/bin/sh\nexec "${FAKE}" 3<&1\n`);
    chmodSync(wrapper, 0o755);
    const { spawnSync } = await import("node:child_process");
    const out = spawnSync(wrapper, [], { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 15_000 });
    expect(JSON.parse(out.stdout.trim().split("\n").at(-1) ?? "{}")).toMatchObject({ ok: false, error: "caller" });
  });
});

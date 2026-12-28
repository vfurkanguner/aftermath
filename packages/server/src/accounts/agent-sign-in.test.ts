import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { sandboxSkip } from "../test-support/sandbox-skip.js";
import { type LoginProcess, asksAgain, makeAgentSignIn, ptyLogin, readLoginOutput } from "./agent-sign-in.js";

/** A login stand-in: the test prints its output and ends it. */
const fakeLogin = () => {
  let data: (s: string) => void = () => undefined;
  let exit: (c: number) => void = () => undefined;
  const written: string[] = [];
  const proc: LoginProcess = {
    onData: (cb) => {
      data = cb;
    },
    onExit: (cb) => {
      exit = cb;
    },
    write: (s) => void written.push(s),
    kill: () => exit(137),
  };
  return { proc, print: (s: string) => data(s), exit: (c: number) => exit(c), written };
};

const run = <A>(e: Effect.Effect<A>) => Effect.runPromise(e);
const tick = () => new Promise((r) => setTimeout(r, 5));

describe("agent sign-in (AFT-645)", () => {
  it("a started sign-in reports its link and device code", async () => {
    const login = fakeLogin();
    const signIn = makeAgentSignIn({ spawnLogin: () => Effect.succeed(login.proc), firstLinkWaitMs: 1000 });
    setTimeout(() => login.print("Open this link\n\u001b[94mhttps://auth.example/codex/device\u001b[0m\nand enter the code ABCD-12345\n"), 1);
    const s = await run(signIn.start("codex"));
    expect(s).toMatchObject({ state: "started", url: "https://auth.example/codex/device", deviceCode: "ABCD-12345", failure: null });
  });

  it("a sign-in that asks for a code waits for it, then is done", async () => {
    const login = fakeLogin();
    const signIn = makeAgentSignIn({ spawnLogin: () => Effect.succeed(login.proc), firstLinkWaitMs: 1000 });
    setTimeout(() => login.print("Browser didn't open? Use the url below:\nhttps://claude.example/oauth?code=true\n\nPaste code here if prompted > "), 1);
    const s = await run(signIn.start("claude"));
    expect(s.state).toBe("waiting-for-code");
    const after = await run(signIn.sendCode(s.id, "the-code#state\n"));
    expect(after?.state).toBe("started");
    expect(login.written).toEqual(["the-code#state\r"]);
    login.exit(0);
    await tick();
    expect((await run(signIn.get(s.id)))?.state).toBe("done");
  });

  it("after a pasted code, only a prompt left open asks for one again", async () => {
    const login = fakeLogin();
    const signIn = makeAgentSignIn({ spawnLogin: () => Effect.succeed(login.proc), firstLinkWaitMs: 1000 });
    const prompt = "Paste code here if prompted > ";
    setTimeout(() => login.print(`https://claude.example/oauth?code=true\n\n${prompt}`), 1);
    const s = await run(signIn.start("claude"));
    await run(signIn.sendCode(s.id, "the-code"));
    const state = async () => (await run(signIn.get(s.id)))?.state;
    // The paste's echo, then the prompt drawn again with the code in it.
    login.print("the-code");
    expect(await state()).toBe("started");
    login.print(`\r\u001b[2K${prompt}the-code\r\nChecking the authorization code\r\n`);
    expect(await state()).toBe("started");
    login.print(`Invalid code.\r\n${prompt}`);
    expect(await state()).toBe("waiting-for-code");
    expect(asksAgain("antigravity", "4/abc\r\n")).toBe(false);
    expect(asksAgain("antigravity", "4/abc\r\nTry again\r\n> ")).toBe(true);
  });

  it("Antigravity's link alone asks for the code, whatever its prompt says", async () => {
    const link = `https://accounts.google.com/o/oauth2/v2/auth?scope=${"a".repeat(600)}`;
    expect(readLoginOutput("antigravity", `Open:\r\n${link}\r\n> `)).toEqual({ url: link, deviceCode: null, asksForCode: true });
    expect(readLoginOutput("antigravity", "Starting\u2026").asksForCode).toBe(false);
    const login = fakeLogin();
    const signIn = makeAgentSignIn({ spawnLogin: () => Effect.succeed(login.proc), firstLinkWaitMs: 1000 });
    setTimeout(() => login.print(`${link}\n`), 1);
    const s = await run(signIn.start("antigravity"));
    expect(s.state).toBe("waiting-for-code");
    await run(signIn.sendCode(s.id, "4/abc"));
    expect(login.written).toEqual(["4/abc\r"]);
  });

  it("a login that fails reports failed", async () => {
    const login = fakeLogin();
    const signIn = makeAgentSignIn({ spawnLogin: () => Effect.succeed(login.proc), firstLinkWaitMs: 1000 });
    setTimeout(() => {
      login.print("https://claude.example/oauth\nOAuth error: invalid code\n");
      login.exit(1);
    }, 1);
    const s = await run(signIn.start("claude"));
    await tick();
    expect(await run(signIn.get(s.id))).toMatchObject({ state: "failed", failure: "exited", detail: "OAuth error: invalid code" });
  });

  it("no CLI to run reports cli-missing", async () => {
    const signIn = makeAgentSignIn({ spawnLogin: () => Effect.succeed(null) });
    expect(await run(signIn.start("codex"))).toMatchObject({ state: "failed", failure: "cli-missing", url: null });
  });

  it("a login still being installed answers without a link, and one cancelled meanwhile is stopped", async () => {
    const login = fakeLogin();
    let ready: (p: LoginProcess) => void = () => undefined;
    const installing = Effect.promise(() => new Promise<LoginProcess>((r) => (ready = r)));
    const signIn = makeAgentSignIn({ spawnLogin: () => installing, firstLinkWaitMs: 5, timeoutMs: 20 });
    const s = await run(signIn.start("antigravity"));
    expect(s).toMatchObject({ state: "started", url: null });
    await new Promise((r) => setTimeout(r, 40));
    let killed = false;
    ready({ ...login.proc, kill: () => (killed = true) });
    await tick();
    expect(killed).toBe(true);
    expect(await run(signIn.get(s.id))).toMatchObject({ state: "failed", failure: "timed-out" });
  });

  /** A machine whose `agy` is missing until its install command writes one that prints a link and waits. */
  const missingCli = () => {
    const home = mkdtempSync(join(tmpdir(), "sign-in-"));
    const env = { HOME: home, PATH: `/usr/bin:/bin:${home}/.local/bin` };
    const script = `mkdir -p ${home}/.local/bin && printf '#!/bin/sh\\necho "$@ https://accounts.example/x"; read c' > ${home}/.local/bin/agy && chmod +x ${home}/.local/bin/agy`;
    const accounts = {
      defaultFor: () => Effect.succeed({ id: "a" }),
      terminalCommand: (_id: string, action: string) =>
        Effect.succeed({ command: action === "install" ? { file: "/bin/sh", args: ["-c", script], env } : { file: "agy", args: [action], env } }),
    } as unknown as Parameters<typeof ptyLogin>[0];
    return { home, accounts };
  };

  it("a missing CLI is reported missing, not installed, on the owner's own machine", async () => {
    const { home, accounts } = missingCli();
    expect(await run(ptyLogin(accounts)("antigravity", null))).toBeNull();
    expect(existsSync(join(home, ".local"))).toBe(false);
    rmSync(home, { recursive: true, force: true });
  });

  const INSTALLS = "on a cloud host a missing CLI is installed first";
  sandboxSkip(it, INSTALLS, "it opens a real PTY, and the sandbox allows no writes to /dev/ptmx or /dev/ttys*")(INSTALLS, async () => {
    const { home, accounts } = missingCli();
    const signIn = makeAgentSignIn({ spawnLogin: ptyLogin(accounts, true), firstLinkWaitMs: 5_000 });
    expect(await run(signIn.start("antigravity"))).toMatchObject({ state: "waiting-for-code", url: "https://accounts.example/x" });
    const again = await run(signIn.start("antigravity"));
    expect(again.state).toBe("waiting-for-code");
    await run(signIn.sendCode(again.id, "ok"));
    rmSync(home, { recursive: true, force: true });
  });

  it("a login nobody finishes times out; an unknown id is null", async () => {
    const login = fakeLogin();
    const signIn = makeAgentSignIn({ spawnLogin: () => Effect.succeed(login.proc), firstLinkWaitMs: 1, timeoutMs: 10 });
    const s = await run(signIn.start("claude"));
    await new Promise((r) => setTimeout(r, 30));
    expect((await run(signIn.get(s.id)))?.failure).toBe("timed-out");
    expect(await run(signIn.get("nope"))).toBeNull();
  });

  it("reads Claude's link without a device code", () => {
    expect(readLoginOutput("claude", "Visit: https://claude.ai/oauth/authorize?x=1.\nPaste code here")).toEqual({ url: "https://claude.ai/oauth/authorize?x=1", deviceCode: null, asksForCode: true });
  });
});

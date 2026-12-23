import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { type LoginProcess, makeAgentSignIn, readLoginOutput } from "./agent-sign-in.js";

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

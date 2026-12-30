// Outside agents: an agent that does not run in Aftermath connects over MCP, on the real built app
// with the MCP SDK's own client in its place, and a terminal uses the `aftermath` command.
//
// How this can fail (written before the code):
// - something answers before the owner turned it on, or still does after they turned it off;
// - an agent gets in without the owner's yes, or a refused one gets a token;
// - a real MCP client cannot find its way through the sign-in;
// - a thread it starts does not say who asked, or a risky step goes on without the owner;
// - the thread it starts can use what is the owner's (their other threads, browser, terminal, notes);
// - its answer does not come back, or the thread does not say that it did;
// - an agent that may only look can start work; a disconnected one still gets in;
// - the command the app shows does not work when it is typed.
import { execFile } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { disposeTracker, newTracker, p11, setupP10, setWindowSize, UI_MS, WIDE_WINDOW } from "./helpers/phase11";

const { screenshot, record, writeReport } = p11;
const tr = newTracker();
const here = dirname(fileURLToPath(import.meta.url));
const ENV = { AFTERMATH_TEST_SCRIPTED_AGENT: resolve(here, "fixtures/agent/outside-agents") };
const SPEC = "outside-agents";

test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

const openPage = async (page: Page): Promise<void> => {
  await page.keyboard.press("Meta+Comma");
  await expect(page.locator('[data-testid="settings-panel"][data-state="ready"]')).toBeVisible({ timeout: UI_MS });
  await page.locator('[data-testid="settings-tab"][data-tab="outside"]').click();
};
const setup = async () => {
  const e = await setupP10(tr, ENV);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await openPage(e.page);
  return e;
};
/** Turns it on and reads the address off the line for Claude Code. */
const turnOn = async (page: Page): Promise<string> => {
  await page.getByTestId("outside-allowed").click();
  await expect(page.getByTestId("outside-none")).toBeVisible({ timeout: UI_MS });
  await page.getByTestId("outside-connect-open").click();
  await screenshot(page, SPEC, "choose");
  await page.getByTestId("outside-kind-claude-code").click();
  const line = await page.getByTestId("outside-line").innerText();
  expect(line).toMatch(/^claude mcp add --scope user --transport http aftermath http:\/\/localhost:\d+\/mcp$/);
  await expect(page.getByTestId("outside-waiting")).toBeVisible();
  await screenshot(page, SPEC, "command");
  return line.split(" ").at(-1)!;
};

const sdk = (path: string): Promise<Record<string, any>> => {
  const from = createRequire(join(here, "../packages/server/package.json"));
  return import(pathToFileURL(from.resolve(`@modelcontextprotocol/sdk/${path}`)).href) as Promise<Record<string, any>>;
};
const BACK = "http://localhost:53999/callback";
/** An MCP client as Claude Code is one: finds the sign-in by itself, opens the browser page, waits. */
const outsideAgent = async (url: string, name = "Claude Code") => {
  const { Client } = await sdk("client/index.js");
  const { StreamableHTTPClientTransport } = await sdk("client/streamableHttp.js");
  const kept: { client?: any; tokens?: any; verifier?: string; page?: URL } = {};
  const provider = {
    redirectUrl: BACK,
    clientMetadata: { client_name: name, redirect_uris: [BACK], grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" },
    clientInformation: () => kept.client,
    saveClientInformation: (c: unknown) => void (kept.client = c),
    tokens: () => kept.tokens,
    saveTokens: (t: unknown) => void (kept.tokens = t),
    redirectToAuthorization: (u: URL) => void (kept.page = u),
    saveCodeVerifier: (v: string) => void (kept.verifier = v),
    codeVerifier: () => kept.verifier,
  };
  const make = () => ({ client: new Client({ name, version: "1.0.0" }), transport: new StreamableHTTPClientTransport(new URL(url), { authProvider: provider }) });
  const first = make();
  await first.client.connect(first.transport).catch(() => undefined);
  expect(kept.page, "the client was sent to sign in").toBeDefined();
  // The browser: the page, then what its script asks.
  const opened = await fetch(kept.page!, { redirect: "manual" });
  const id = opened.headers.get("location")!.split("#")[1]!;
  const answered = async (): Promise<URL> => {
    for (;;) {
      const { next } = (await (await fetch(new URL(`/authorize/page/wait?id=${id}`, url))).json()) as { next: string | null };
      if (next !== null) return new URL(next);
      await new Promise((r) => setTimeout(r, 200));
    }
  };
  return {
    answered,
    finish: async () => {
      const code = (await answered()).searchParams.get("code")!;
      await first.transport.finishAuth(code);
      const second = make();
      await second.client.connect(second.transport);
      const call = async (tool: string, args: object = {}): Promise<{ text: string; isError?: boolean }> => {
        const r = await second.client.callTool({ name: tool, arguments: args }, undefined, { timeout: 60_000 });
        return { text: r.content[0].text, isError: r.isError };
      };
      return { call, client: second.client };
    },
  };
};

test("an-outside-agent-starts-a-thread-and-the-owner-decides", async () => {
  test.setTimeout(120_000);
  const e = await setup();
  const { page } = e;
  await expect(page.getByTestId("outside-can")).toBeVisible();
  await screenshot(page, SPEC, "off");
  const url = await turnOn(page);

  const signing = await outsideAgent(url);
  const ask = page.getByTestId("outside-approve");
  await expect(ask).toBeVisible({ timeout: UI_MS });
  await expect(ask).toContainText("Claude Code wants to connect");
  await expect(ask).toContainText("From your terminal on this Mac.");
  await expect(ask.getByTestId("outside-permission-ask")).toHaveAttribute("data-checked", "true");
  await screenshot(page, SPEC, "approve");
  await ask.getByTestId("outside-allow").click();
  const agent = await signing.finish();
  const row = page.getByTestId("outside-row");
  await expect(row).toHaveCount(1, { timeout: UI_MS });
  await expect(row).toContainText("Start work, ask me first");
  await expect(row).toContainText("Now");
  await expect(page.getByTestId("outside-connect")).toHaveCount(0);
  await screenshot(page, SPEC, "connected");

  const project = (await agent.call("list_projects")).text.split("  ")[0]!;
  const id = /thread (\S+)/.exec((await agent.call("start_thread", { project, message: "find the slowest test and make it faster" })).text)![1]!;
  expect((await agent.call("wait_for_answer", { thread: id })).text).toContain("It now takes under one.");
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"), { readOnly: true });
  const tools = (db.prepare("SELECT body FROM messages WHERE thread_id = ?").all(id) as { body: string }[]).map((r) => r.body).find((b) => b.includes("aftermath-artifacts: ")) ?? "";
  db.close();
  expect(tools, "the turn's tools were written down").toContain("artifact_publish");
  for (const owner of ["artifact_share", "aftermath-browser", "aftermath-terminal", "aftermath-notes", "aftermath-sessions", "aftermath-consult", "aftermath-device"]) expect(tools).not.toContain(owner);
  await agent.call("add_card", { project, title: "Speed up the login test" });
  await agent.call("add_card", { project, title: "Speed up the cart test" });

  // Its thread says who asked and that the answer went back.
  await page.getByTestId("settings-close").click();
  await page.locator(`[data-testid="thread-item"][data-thread-id="${id}"], [data-thread-id="${id}"]`).first().click();
  await expect(page.getByTestId("from-outside")).toHaveText("From Claude Code in your terminal", { timeout: UI_MS });
  await expect(page.getByTestId("outside-has-answer")).toHaveText("Claude Code has the answer");
  await screenshot(page, SPEC, "thread");

  // A risky step waits for the owner, and the agent is told so.
  await agent.call("send_message", { thread: id, message: "push it" });
  const card = page.getByTestId("approval-card");
  await expect(card).toBeVisible({ timeout: UI_MS });
  await expect(card.getByTestId("approval-outside")).toHaveText("Claude Code asked for it. Only you can say yes.");
  expect((await agent.call("wait_for_answer", { thread: id })).text).toContain("It waits for the owner");
  await screenshot(page, SPEC, "asks");
  await card.getByTestId("approval-deny").click();
  expect((await agent.call("wait_for_answer", { thread: id })).text).toContain("not pushed");

  // What it did, then less for it, then nothing.
  await openPage(page);
  await page.getByTestId("outside-open").click();
  const dialog = page.getByTestId("outside-agent");
  await expect(dialog.getByTestId("outside-lately")).toContainText("Asked to run “git push origin main”, you said no");
  await expect(dialog.getByTestId("outside-lately")).toContainText(`Added 2 cards to ${project}`);
  await screenshot(page, SPEC, "agent");
  await dialog.getByTestId("outside-permission-look").click();
  await expect(dialog.getByTestId("outside-permission-look")).toHaveAttribute("data-checked", "true", { timeout: UI_MS });
  const names = ((await agent.client.listTools()) as { tools: { name: string }[] }).tools.map((t) => t.name);
  expect(names).not.toContain("start_thread");
  await dialog.getByTestId("outside-disconnect").click();
  await expect(page.getByTestId("outside-disconnect-confirm")).toBeVisible();
  await screenshot(page, SPEC, "disconnect");
  await page.getByTestId("outside-disconnect-yes").click();
  await expect(page.getByTestId("outside-none")).toBeVisible({ timeout: UI_MS });
  expect((await fetch(url, { method: "POST" })).status).toBe(401);
  await page.getByTestId("outside-allowed").click();
  await expect(page.getByTestId("outside-can")).toBeVisible({ timeout: UI_MS });
  await expect.poll(() => fetch(url).then(() => "open", () => "closed")).toBe("closed");
});

test("a-refused-agent-gets-nothing", async () => {
  const { page } = await setup();
  const url = await turnOn(page);
  const signing = await outsideAgent(url, "Some app");
  const ask = page.getByTestId("outside-approve");
  await expect(ask).toContainText("Some app wants to connect", { timeout: UI_MS });
  await ask.getByTestId("outside-deny").click();
  expect((await signing.answered()).searchParams.get("error")).toBe("access_denied");
  await expect(ask).toHaveCount(0);
});

test("the-terminal-command-the-app-shows-works", async () => {
  const e = await setup();
  const { page } = e;
  await page.getByTestId("outside-allowed").click();
  const shown = await page.getByTestId("outside-command").innerText();
  expect(shown).toContain('thread start "Find the slow test"');
  const command = shown.replace(/ thread start .*/, "");
  const run = (line: string): Promise<{ code: number; out: string; err: string }> =>
    new Promise((r) => execFile("/bin/sh", ["-c", line], { cwd: e.repo, timeout: 60_000 }, (error, out, err) => r({ code: error === null ? 0 : 1, out, err })));
  const started = run(`${command} thread start "find the slow test"`);
  const ask = page.getByTestId("outside-approve");
  await expect(ask).toContainText("Your terminal wants to connect", { timeout: UI_MS });
  await ask.getByTestId("outside-allow").click();
  expect(await started).toMatchObject({ code: 0, out: "The checkout test waited 8 seconds for nothing. It now takes under one.\n" });
  expect((await run(`${command} card add Fix the login`)).out).toContain("to the Backlog of");
  await expect(page.getByTestId("outside-row")).toContainText("Terminal");
});

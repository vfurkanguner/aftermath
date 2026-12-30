import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { launchApp, type Launched } from "./helpers/launch";
import { outsideScratchRoot } from "./helpers/outside-scratch";
import { addProjectRpc, connected, rpcValue, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { createReporter } from "./helpers/report";

// Real Codex and real Antigravity, on the owner's own logins (opt-in, as live-claude.spec.ts):
// a reply, a file written after an approval, a second turn that remembers the first, and a chat
// that switches from one to the other. The temp HOME holds links to the CLIs' own folders; nothing
// of them is read, copied or written here, and only the links are removed.
test.skip(process.env.AFTERMATH_LIVE_AGENTS !== "1", "set AFTERMATH_LIVE_AGENTS=1 to run");

const { screenshot, evidence, record, writeReport } = createReporter("live-agents");
const TURN_MS = 180_000;
const LINKS = [".codex", ".gemini", "Library/Keychains"] as const;
/** ChatGPT.app's own Codex CLI, for a Mac with no `codex` on its PATH. */
const CHATGPT_CODEX = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS";
/** Codex runs its own cheapest model: the owner's `config.toml` may name one the account no longer has. */
const MODEL = { codex: "gpt-5.6-luna", antigravity: "default" } as const;
/**
 * Antigravity runs open only: its sandbox opens `~/.gemini` by path, and refuses to follow this
 * temp HOME's link to it (the same sandboxed turn works on a real HOME).
 */
const RUNS = [["codex", ""], ["codex", "on"], ["antigravity", ""]] as const;

let root: string | undefined;
let repo: string | undefined;
let app: Launched | undefined;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  if (app && info.status !== "passed") await screenshot(app.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await app?.cleanup();
  if (root !== undefined) {
    for (const rel of LINKS) {
      const link = join(root, "home", rel);
      if (existsSync(link) && lstatSync(link).isSymbolicLink()) unlinkSync(link);
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  app = root = repo = undefined;
});
test.afterAll(() => writeReport());

async function start(): Promise<{ app: Launched; projectId: string }> {
  const parent = outsideScratchRoot("live-homes");
  mkdirSync(parent, { recursive: true });
  root = mkdtempSync(join(parent, "aftermath-live-agents-"));
  const home = join(root, "home");
  mkdirSync(join(home, "Library"), { recursive: true });
  for (const rel of LINKS) symlinkSync(join(homedir(), rel), join(home, rel));
  app = await launchApp({ AFTERMATH_TEST_NEW_CHAT_SANDBOX: "", PATH: `${process.env.PATH ?? ""}${delimiter}${CHATGPT_CODEX}` }, { dataDir: join(root, "data"), home });
  await connected(app.page);
  // Not in the temp dir: Antigravity edits files there without asking, so its approval would never show.
  repo = join(root, "proj");
  mkdirSync(repo);
  const git = (...args: string[]): void => void execFileSync("git", ["-C", repo!, "-c", "user.name=e2e", "-c", "user.email=e2e@example.com", ...args]);
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "start");
  return { app, projectId: await addProjectRpc(app.page, repo) };
}

const sandboxOf = (dataDir: string, threadId: string): unknown => {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    return db.prepare("SELECT sandbox FROM threads WHERE id = ?").get(threadId)?.sandbox;
  } finally {
    db.close();
  }
};

const replyOf = (dataDir: string, threadId: string, turnId: string): string =>
  storedEvents(dataDir, threadId)
    .filter((e) => e.turnId === turnId && e.type === "text-delta")
    .map((e) => String(e.body.text ?? ""))
    .join("");

/** A new Ask-mode thread. Codex reads its account's models on its first connection, so a first turn on "default" fetches them. */
async function newThread(l: Launched, projectId: string, agent: keyof typeof MODEL, title: string): Promise<string> {
  const create = (model: string) => rpcValue<{ id: string }>(l.page, "CreateThread", { projectId, agent, model, permissionMode: "ask", title });
  if (agent === "codex") await turn(l, (await create("default")).id, "Reply with exactly: ready");
  const { id } = await create(MODEL[agent]);
  await open(l, id);
  return id;
}

/** Sends one message, answers its approval cards, and returns how it ended. */
async function turn(l: Launched, threadId: string, text: string): Promise<{ reply: string; asked: number; end: string; error: string }> {
  const id = await sendRpc(l.page, threadId, text);
  const pending = l.page.getByTestId("approval-approve");
  let done = false;
  const approving = (async () => {
    while (!done) {
      if ((await pending.count()) > 0) await pending.first().click({ timeout: 2_000 }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 300));
    }
  })();
  try {
    const end = await waitTurnEnd(l.dataDir, threadId, id, TURN_MS);
    const asked = storedEvents(l.dataDir, threadId).filter((e) => e.turnId === id && e.type === "approval-request").length;
    return { reply: replyOf(l.dataDir, threadId, id), asked, end: end.type, error: end.type === "turn-completed" ? "" : JSON.stringify(end.body) };
  } finally {
    done = true;
    await approving;
  }
}

const open = async (l: Launched, threadId: string): Promise<void> => {
  const row = l.page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`).first();
  await row.scrollIntoViewIfNeeded();
  await row.click();
};

for (const [agent, sandbox] of RUNS) {
  const title = `live-${agent}-${sandbox === "on" ? "sandboxed" : "open"}`;
  test(title, async () => {
    test.setTimeout(TURN_MS * 3);
    const { app: l, projectId } = await start();
    const id = await newThread(l, projectId, agent, title);
    if (sandbox === "on") await rpcValue(l.page, "SetThreadSandbox", { threadId: id, sandbox });
    expect(sandboxOf(l.dataDir, id)).toBe(sandbox === "on" ? "on" : "off");
    const first = await turn(l, id, "The code word is PAPAYA. Reply with exactly: ready");
    expect(first.error).toBe("");
    expect(first.reply.toLowerCase()).toContain("ready");
    const write = await turn(l, id, "Create a file named live.txt in the project folder containing exactly the code word I gave you. Then reply: done");
    const tools = storedEvents(l.dataDir, id).filter((e) => /^(tool|approval)/.test(e.type)).map((e) => `${e.type}:${String(e.body.toolName ?? e.body.name ?? "")}`);
    evidence(title, { first, write, sandbox, tools });
    expect(write.error).toBe("");
    // Ask mode asks before a file is written, sandboxed or not.
    expect(write.asked).toBeGreaterThan(0);
    expect(readFileSync(join(repo!, "live.txt"), "utf8").trim()).toBe("PAPAYA");
    await screenshot(l.page, title, "done");
  });
}

test("live-switch-codex-to-antigravity", async () => {
  test.setTimeout(TURN_MS * 3);
  const { app: l, projectId } = await start();
  const id = await newThread(l, projectId, "codex", "switch");
  const first = await turn(l, id, "The code word is PAPAYA. Reply with exactly: ready");
  expect(first.error).toBe("");
  const panel = l.page.locator(`[data-testid="chat-panel"][data-thread-id="${id}"]`);
  await panel.getByTestId("composer-controls").getByTestId("agent-picker").click();
  await l.page.locator('[data-testid="agent-option"][data-agent="antigravity"]').hover();
  await l.page.locator('[data-testid="model-menu"][data-agent="antigravity"]').getByRole("option").first().click();
  await expect(panel.getByTestId("agent-picker")).toHaveAttribute("title", /Antigravity/, { timeout: 15_000 });
  // From the composer: the pick is its own until the next message goes out with it.
  await panel.getByTestId("composer-input").fill("What is the code word? Reply with only that word.");
  await panel.getByTestId("composer-send").click();
  const started = () => storedEvents(l.dataDir, id).filter((e) => e.type === "turn-started");
  await expect.poll(() => started().map((e) => e.body.agent), { timeout: TURN_MS }).toEqual(["codex", "antigravity"]);
  const turnId = started().at(-1)!.turnId;
  const end = await waitTurnEnd(l.dataDir, id, turnId, TURN_MS);
  const reply = replyOf(l.dataDir, id, turnId);
  evidence("live-switch-codex-to-antigravity", { first, second: { reply, end: end.type } });
  expect(end.type, JSON.stringify(end.body)).toBe("turn-completed");
  expect(reply).toContain("PAPAYA");
  await screenshot(l.page, "live-switch-codex-to-antigravity", "done");
});

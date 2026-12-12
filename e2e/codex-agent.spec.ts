// Codex as a second agent (2026-12-12), on the real built app with the scripted agent standing in
// for Codex (the registry runs it under Codex's info and account recipe in E2E): a chat and a card
// can run on Codex, on the seeded Codex account, and a project can have its cards reviewed by the
// other agent.
//
// How this can fail (written before the code):
// - Codex is not offered (no agent in `GetAgents`, no `codex-default` account), or a Codex thread
//   is refused because its model or account is checked against Claude's;
// - a Codex chat's turn runs on Claude (its `turn-started` says `claude`) or on a Claude account;
// - a card switched to Codex keeps its Claude account (refused as the wrong kind), or its run
//   starts on Claude;
// - with "review with the other agent" on, the review thread runs on the card's own agent, or on
//   the card's account (a Claude account under Codex).
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { cardDetail, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { rpcValue, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, p13, setupP13, type P13Env } from "./helpers/phase13";
import { PIPELINE_ENV, PIPELINE_TURN_MS, pipelineDetail, setBoardSettings, threadOfCard } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const TURN_MS = 30_000;
const POLL = { intervals: [250] };

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const setup = async (): Promise<P13Env> => {
  const e = await setupP13(tr, e2eLaunchEnv());
  await setBoardSettings(e.page, { autoPipeline: false });
  return e;
};

const turnStartedAgent = (e: P13Env, threadId: string): unknown =>
  storedEvents(e.dataDir, threadId).find((ev) => ev.type === "turn-started")?.body.agent;

/** A thread's agent, account and model, read-only from the app's SQLite file. */
const threadOfDb = (e: P13Env, threadId: string) => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"), { readOnly: true });
  try {
    return db.prepare("SELECT agent, account_id, model FROM threads WHERE id = ?").get(threadId) as
      | { agent: string; account_id: string; model: string }
      | undefined;
  } finally {
    db.close();
  }
};

test("codex-chat-runs-on-codex", async () => {
  test.setTimeout(TURN_MS * 3);
  const e = await setup();
  const agents = await rpcValue<{ id: string; label: string }[]>(e.page, "GetAgents", {});
  expect(agents.map((a) => a.id)).toEqual(["claude", "codex"]);
  expect(agents.find((a) => a.id === "codex")?.label).toBe("Codex");

  const thread = await rpcValue<{ id: string; accountId: string }>(e.page, "CreateThread", {
    projectId: e.projectId,
    agent: "codex",
    model: "default",
    permissionMode: "auto",
    title: "codex chat",
  });
  expect(thread.accountId).toBe("codex-default");
  // A Claude account under Codex is refused.
  const wrong = await rawRpc(e.page, "CreateThread", {
    projectId: e.projectId,
    agent: "codex",
    model: "default",
    permissionMode: "auto",
    title: "codex chat on claude",
    accountId: "claude-default",
  });
  expect(wrong.ok).toBe(false);

  const turn = await sendRpc(e.page, thread.id, "echo hello codex");
  const end = await waitTurnEnd(e.dataDir, thread.id, turn, TURN_MS);
  expect(end.type).toBe("turn-completed");
  expect(turnStartedAgent(e, thread.id)).toBe("codex");
  await screenshot(e.page, "codex-chat-runs-on-codex", "chat");
  evidence("codex-chat-runs-on-codex", { threadId: thread.id, account: thread.accountId, agent: "codex" });
});

test("codex-card-runs-on-codex", async () => {
  test.setTimeout(TURN_MS * 4);
  const e = await setup();

  // A card made on Claude, switched to Codex before its chat: it takes Codex's default account.
  const c = await rpcCard(e.page, e.projectId, "echo codex card", { column: "backlog" });
  const switched = await rawRpc(e.page, "UpdateCard", { cardId: c.id, agent: "codex" });
  expect(switched.ok).toBe(true);
  await expect
    .poll(async () => {
      const d = (await cardDetail(e.page, c.id)).card as unknown as { agent: string; accountId: string };
      return [d.agent, d.accountId];
    }, { timeout: TURN_MS, ...POLL })
    .toEqual(["codex", "codex-default"]);

  await rpcMove(e.page, c.id, "in_progress", 0);
  const threadId = await threadOfCard(e, c.id);
  const end = await waitTurnEnd(e.dataDir, threadId, undefined, TURN_MS);
  expect(end.type).toBe("turn-completed");
  expect(turnStartedAgent(e, threadId)).toBe("codex");

  // The project's default card agent: a new card with none named is Codex's.
  const set = await rawRpc(e.page, "SetBoardAgents", { projectId: e.projectId, defaultAgent: "codex" });
  expect(set.ok).toBe(true);
  expect(set.ok ? set.value : null).toEqual({ defaultAgent: "codex", reviewAgent: "same" });
  const next = await rpcCard(e.page, e.projectId, "echo default agent card", { column: "backlog" });
  expect((next as unknown as { agent: string }).agent).toBe("codex");

  await screenshot(e.page, "codex-card-runs-on-codex", "board");
  evidence("codex-card-runs-on-codex", { cardId: c.id, agent: "codex", defaultAgent: "codex" });
});

test("cross-model-review-runs-on-the-other-agent", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 6);
  // The pipeline on: an implement run that ends starts its review by itself.
  const e = await setupP13(tr, PIPELINE_ENV);
  const set = await rawRpc(e.page, "SetBoardAgents", { projectId: e.projectId, reviewAgent: "other" });
  expect(set.ok).toBe(true);
  // A Claude card: its review runs on Codex, on Codex's default account and model.
  const c = await rpcCard(e.page, e.projectId, "pipe-approve cross model");
  await rpcMove(e.page, c.id, "in_progress", 0);
  let reviewThread: string | null = null;
  await expect
    .poll(async () => (reviewThread = (await pipelineDetail(e, c.id)).review?.threadId ?? null) !== null, {
      timeout: PIPELINE_TURN_MS * 4,
      ...POLL,
    })
    .toBe(true);
  const card = threadOfDb(e, (await pipelineDetail(e, c.id)).card.threadId!);
  const review = threadOfDb(e, reviewThread!);
  expect([card?.agent, card?.account_id]).toEqual(["claude", "claude-default"]);
  expect([review?.agent, review?.account_id, review?.model]).toEqual(["codex", "codex-default", "default"]);
  await screenshot(e.page, "cross-model-review-runs-on-the-other-agent", "board");
  evidence("cross-model-review-runs-on-the-other-agent", { cardId: c.id, cardAgent: card?.agent, reviewAgent: review?.agent });
});

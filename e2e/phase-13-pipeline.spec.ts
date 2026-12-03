// Kanban agent pipeline: per-column prompt presets appended to a run's system prompt.
//
// How this can fail (written before the code):
// - the owner's edited preset never reaches the run (the adapter's `systemPrompt` has no append),
//   or reaches it as the user message instead of the system prompt;
// - an empty preset sends nothing instead of the shipped default ("Reset to default" is a no-op);
// - a chat turn off any card thread gets a column preset;
// - an implement run is handed `disallowedTools` (only a review run's write tools are disallowed);
// - a preset past 8,000 characters is stored.
//
// Each test runs the app on a fresh scratch home and data dir, the window hidden; the agent is the
// scripted one, whose `echo-options` fixture replies with the options the real Claude adapter
// handed `query()`. Evidence holds ids, states and flags only, never a preset's text.
import { expect, test } from "@playwright/test";
import { rpcCard, rpcDetailed, rpcMove } from "./helpers/board";
import { createThread, sendRpc, waitTurnEnd } from "./helpers/phase9";
import { disposeP13, newP13Tracker, p13, setupP13, setWindowSize, WINDOW_WIDE } from "./helpers/phase13";
import { echoOf, getPresets, PIPELINE_FIXTURES_DIR, PIPELINE_TURN_MS, setPresets, threadOfCard } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const PRESET_MAX_CHARS = 8_000;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("pipeline-preset-reaches-run", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 4);
  const e = await setupP13(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: PIPELINE_FIXTURES_DIR });
  await setWindowSize(e, WINDOW_WIDE);

  // The owner's Implement preset reaches the card's run as the system-prompt append.
  await setPresets(e.page, e.projectId, { implement: "PRESET-IMPLEMENT-7" });
  const c = await rpcCard(e.page, e.projectId, "echo-options preset");
  await rpcMove(e.page, c.id, "in_progress", 0);
  const threadId = await threadOfCard(e, c.id);
  await waitTurnEnd(e.dataDir, threadId, undefined, PIPELINE_TURN_MS);
  const echo = echoOf(e, threadId);
  expect(echo.systemAppend).toBe("PRESET-IMPLEMENT-7");
  expect(echo.disallowedTools).toBeNull();

  const read = await getPresets(e.page, e.projectId);
  expect(read.implement).toBe("PRESET-IMPLEMENT-7");
  expect(read.review).toBe("");
  expect(read.test).toBe("");
  expect(read.defaults.implement).toContain("commit");
  expect(read.defaults.review).toContain("board_submit_review");

  // Too long: refused, nothing written.
  const tooLong = await rpcDetailed(e.page, "SetBoardPresets", { projectId: e.projectId, implement: "x".repeat(PRESET_MAX_CHARS + 1) });
  expect(tooLong.ok).toBe(false);
  expect(tooLong.ok ? null : tooLong.tag).toBe("CardInvalid");
  expect(tooLong.ok ? null : tooLong.error?.reason).toBe("preset");
  expect((await getPresets(e.page, e.projectId)).implement).toBe("PRESET-IMPLEMENT-7");

  // "Reset to default" (an empty preset): the next run gets the shipped default.
  const reset = await setPresets(e.page, e.projectId, { implement: "" });
  expect(reset.implement).toBe("");
  const d = await rpcCard(e.page, e.projectId, "echo-options reset");
  await rpcMove(e.page, d.id, "in_progress", 0);
  const resetThread = await threadOfCard(e, d.id);
  await waitTurnEnd(e.dataDir, resetThread, undefined, PIPELINE_TURN_MS);
  expect(echoOf(e, resetThread).systemAppend).toBe(reset.defaults.implement);

  // A chat turn off any card thread gets no preset.
  const chat = await createThread(e.page, e.projectId, "plain chat");
  const turn = await sendRpc(e.page, chat.id, "echo-options plain");
  await waitTurnEnd(e.dataDir, chat.id, turn, PIPELINE_TURN_MS);
  const plain = echoOf(e, chat.id);
  expect(plain.systemAppend).toBeNull();
  expect(plain.disallowedTools).toBeNull();

  await screenshot(e.page, "pipeline-preset-reaches-run", "board");
  evidence("pipeline-preset-reaches-run", {
    cardId: c.id,
    presetReachedRun: true,
    disallowedTools: echo.disallowedTools,
    tooLong: tooLong.ok ? "ok" : tooLong.tag,
    resetGetsDefault: true,
    plainChatAppend: plain.systemAppend,
  });
});

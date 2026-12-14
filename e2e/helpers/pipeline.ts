import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";
import { rawRpc } from "./observe";
import { storedEvents } from "./phase9";
import { detailOf, type P13Env } from "./phase13";

/*
 * Kanban agent pipeline helpers (phase-13-pipeline). Evidence built from these holds ids, states
 * and flags only; a preset's text is compared, never recorded.
 */

export { detailOf, prompts, runsOf } from "./phase13";

const here = dirname(fileURLToPath(import.meta.url));
/** The pipeline's scripted-agent fixtures (`echo-options`: the adapter's real options, echoed). */
export const PIPELINE_FIXTURES_DIR = resolve(here, "../fixtures/agent/phase-13-pipeline");
/** A card run's turn (window, start, echo) ends within this. */
export const PIPELINE_TURN_MS = 30_000;
const POLL = { intervals: [250] };

export type PresetPatch = { implement?: string; review?: string; test?: string };
export type PresetsView = {
  implement: string;
  review: string;
  test: string;
  defaults: { implement: string; review: string; test: string };
};

/** `SetBoardPresets`; throws on any failure. */
export async function setPresets(page: Page, projectId: string, patch: PresetPatch): Promise<PresetsView> {
  const exit = await rawRpc(page, "SetBoardPresets", { projectId, ...patch });
  if (!exit.ok) throw new Error(`SetBoardPresets failed: ${exit.tag}`);
  return exit.value as PresetsView;
}

/** `GetBoardPresets`; throws on any failure. */
export async function getPresets(page: Page, projectId: string): Promise<PresetsView> {
  const exit = await rawRpc(page, "GetBoardPresets", { projectId });
  if (!exit.ok) throw new Error(`GetBoardPresets failed: ${exit.tag}`);
  return exit.value as PresetsView;
}

/** The echo fields the pipeline checks (`OPTIONS ` + JSON, from the Claude adapter's real options). */
export type EchoView = {
  systemAppend: string | null;
  disallowedTools: string[] | null;
  sdkMcp: Record<string, string[]> | null;
};

/** The newest `OPTIONS ` echo stored on a thread, parsed. */
export function echoOf(e: P13Env, threadId: string): EchoView {
  const deltas = storedEvents(e.dataDir, threadId).filter((ev) => ev.type === "text-delta");
  const turns = [...new Set(deltas.map((ev) => ev.turnId))].reverse();
  for (const turn of turns) {
    const text = deltas
      .filter((ev) => ev.turnId === turn)
      .map((ev) => String(ev.body.text ?? ""))
      .join("");
    const at = text.indexOf("OPTIONS ");
    if (at >= 0) return JSON.parse(text.slice(at + "OPTIONS ".length)) as EchoView;
  }
  throw new Error("no OPTIONS echo on the thread");
}

/** Waits until the card has a thread (its first run started); returns it. */
export async function threadOfCard(e: P13Env, cardId: string, ms = PIPELINE_TURN_MS): Promise<string> {
  let threadId: string | null = null;
  await expect
    .poll(
      async () => {
        threadId = (await detailOf(e, cardId)).card.threadId;
        return threadId !== null;
      },
      { timeout: ms, ...POLL },
    )
    .toBe(true);
  return threadId!;
}

/** The pipeline's launch env: its fixtures, and "Run the pipeline automatically" on by default. */
export const PIPELINE_ENV: Record<string, string> = {
  AFTERMATH_TEST_SCRIPTED_AGENT: PIPELINE_FIXTURES_DIR,
  AFTERMATH_TEST_PIPELINE_DEFAULT: "on",
};

/** A finding of a review verdict, as `GetCard` returns it. */
export type ReviewFindingView = { file?: string; line?: number; severity: string; text: string };
/** `CardDetail.review`. */
export type ReviewView = {
  runId: string;
  state: string;
  threadId: string | null;
  report: { verdict: "approve" | "changes"; summary: string; findings: ReviewFindingView[] } | null;
  error: string | null;
  endedAt: string | null;
  /** The findings `report.previous` numbers (the verdict before an anchored re-review). */
  previousFindings?: ReviewFindingView[];
};
/** `GetCard` with the pipeline's fields typed. */
export type PipelineDetail = Awaited<ReturnType<typeof detailOf>> & {
  review: ReviewView | null;
  activity: { at: string; text: string }[];
  card: { column: string; queuePosition: number | null };
  /** Automatic returns to In progress since the owner last acted (Task 5). */
  autoRounds: number;
};
export const pipelineDetail = async (e: P13Env, cardId: string): Promise<PipelineDetail> =>
  (await detailOf(e, cardId)) as PipelineDetail;

/** Waits until the card's runs (newest first, `kind:state`) are exactly `want`. */
export async function waitRuns(e: P13Env, cardId: string, want: string[], ms = PIPELINE_TURN_MS * 4): Promise<void> {
  await expect
    .poll(async () => (await detailOf(e, cardId)).runs.map((r) => `${r.kind}:${r.state}`), { timeout: ms, ...POLL })
    .toEqual(want);
}

/** `SetBoardSettings`; throws on any failure. */
export async function setBoardSettings(page: Page, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
  const exit = await rawRpc(page, "SetBoardSettings", patch);
  if (!exit.ok) throw new Error(`SetBoardSettings failed: ${exit.tag}`);
  return exit.value as Record<string, unknown>;
}

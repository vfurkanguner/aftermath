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

import type { BoardSetupAgentState, BoardSetupRun } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { actionErrorCopy } from "./board";
import { call } from "./connection";

/*
 * Board setup by an agent: "Set up board" starts the setup turn (`StartBoardSetupAgent`), the sheet
 * follows it (`GetBoardSetupAgent`, polled while it works) and Cancel stops it. Board settings
 * reads "Last set up" from the same state (`useBoardSetupState`).
 */

export type StartResult =
  | { readonly ok: true; readonly run: BoardSetupRun }
  /** `unavailable`: no account or the turn could not start; the sheet shows the detection. */
  | { readonly ok: false; readonly message: string };

const tagOf = (e: unknown): string | null =>
  typeof e === "object" && e !== null && "_tag" in e && typeof (e as { _tag: unknown })._tag === "string" ? (e as { _tag: string })._tag : null;

export const startBoardSetupAgent = async (projectId: string): Promise<StartResult> => {
  const r = await call((c) => c.StartBoardSetupAgent({ projectId }));
  if (r.ok) return { ok: true, run: r.value };
  if (tagOf(r.error) === "BoardSetupAgentUnavailable") return { ok: false, message: (r.error as { message: string }).message };
  return { ok: false, message: actionErrorCopy(r.error) };
};

export const boardSetupAgentState = async (projectId: string): Promise<BoardSetupAgentState | null> => {
  const r = await call((c) => c.GetBoardSetupAgent({ projectId }));
  return r.ok ? r.value : null;
};

export const cancelBoardSetupAgent = async (projectId: string): Promise<void> => {
  await call((c) => c.CancelBoardSetupAgent({ projectId }));
};

/** How often the sheet asks while the agent works. */
export const SETUP_POLL_MS = 700;

/**
 * The project's setup state, read once (and again when `projectId` or `refresh` changes): for
 * Board settings' "Last set up". Null until read.
 */
export const useBoardSetupState = (projectId: string, refresh = 0): BoardSetupAgentState | null => {
  const [state, setState] = useState<BoardSetupAgentState | null>(null);
  useEffect(() => {
    let live = true;
    void boardSetupAgentState(projectId).then((s) => {
      if (live) setState(s);
    });
    return () => {
      live = false;
    };
  }, [projectId, refresh]);
  return state;
};

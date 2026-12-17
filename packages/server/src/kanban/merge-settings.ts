import { MERGE_AUTO_KEY_PREFIX, MERGE_CHECKS_KEY_PREFIX } from "@aftermath/contracts";
import { Effect } from "effect";
import * as Settings from "../db/settings.js";
import { projectKey } from "./e2e-config.js";
import type { MergeHooks } from "./engine.js";
import { cleanMergeChecks, serializeMergeChecks } from "./merge-queue.js";

/**
 * C3 `SetMergeSettings`: writes the project's merge settings (`auto`, `checks`; each only when
 * given). A bad checks list writes nothing: false. AFT-561: once saved, a pass of the project's
 * queue that retries its waiting cards (as unpausing does): new checks or auto merge may unstick
 * them, and before this they waited for the next sync cycle.
 */
export const saveMergeSettings = (
  hooks: () => Pick<MergeHooks, "kick"> | null,
  p: { readonly projectId: string; readonly auto?: boolean | undefined; readonly checks?: ReadonlyArray<string> | undefined },
) =>
  Effect.gen(function* () {
    // Checked before anything is written: a bad list writes nothing.
    const cleaned = p.checks === undefined ? undefined : cleanMergeChecks(p.checks);
    if (cleaned === null) return false;
    if (p.auto !== undefined) yield* Settings.set(projectKey(MERGE_AUTO_KEY_PREFIX, p.projectId), p.auto ? "true" : "false");
    if (cleaned !== undefined) yield* Settings.set(projectKey(MERGE_CHECKS_KEY_PREFIX, p.projectId), serializeMergeChecks(cleaned));
    const queue = hooks();
    if (queue !== null) yield* queue.kick(p.projectId, true);
    return true;
  });

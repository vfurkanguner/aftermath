// The board's slot handshake (owner 2026-12-08: at most one whole-suite run at a time).
//
// The board tells an unsandboxed suite two files (`E2E_PLAN_FILE`, `E2E_GO_FILE`, in its output
// dir). Once the selection is known, and before the install, build or any spec, this writes the
// plan (whole suite or not, how many tests of how many, the time the main check needs) and waits
// for the board's go: an affected-tests run gets it at once; a whole-suite run waits for the one
// whole-suite slot while another holds it (its card says "Waiting for the whole-suite slot
// (1 running)"). The go names the slot, the Playwright workers this run gets (fewer beside a
// whole-suite run; from the Mac's own parallelism) and the run's deadline, which starts at the go:
// the wait never counts against the run's time. No env (an older board, a run by hand): no wait.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const PLAN_FILE_ENV = "E2E_PLAN_FILE";
export const GO_FILE_ENV = "E2E_GO_FILE";
const POLL_MS = 250;

/** The go file's content, or null while there is none (or it cannot be read yet). */
export function readGo(path) {
  if (!existsSync(path)) return null;
  try {
    const go = JSON.parse(readFileSync(path, "utf8"));
    if (typeof go !== "object" || go === null) return null;
    return {
      slot: go.slot === "whole-suite" ? "whole-suite" : "test",
      workers: Number.isInteger(go.workers) && go.workers > 0 ? go.workers : null,
      deadlineMs: Number.isFinite(go.deadlineMs) && go.deadlineMs > 0 ? go.deadlineMs : null,
      queuedMs: Number.isFinite(go.queuedMs) && go.queuedMs >= 0 ? go.queuedMs : 0,
    };
  } catch {
    return null;
  }
}

/** Writes the plan (renamed into place: the board never reads half of it). */
export function writePlan(path, plan) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(plan)}\n`);
  renameSync(temp, path);
}

/**
 * Writes `plan` and waits for the board's go: `{ slot, workers, deadlineMs, queuedMs }`, or null
 * when the board asked for no handshake (no `E2E_PLAN_FILE` / `E2E_GO_FILE`). `onWait` is called
 * once if the go does not come at once (a whole-suite run waiting for its slot).
 */
export async function awaitSlot(env, plan, { onWait = () => {}, pollMs = POLL_MS } = {}) {
  const planFile = env[PLAN_FILE_ENV];
  const goFile = env[GO_FILE_ENV];
  if (!planFile || !goFile) return null;
  // Follow-ups G: a go left by an earlier run that died before its clean-up is not this run's
  // answer (it would start at once, past its slot, with a deadline already gone).
  rmSync(goFile, { force: true });
  writePlan(planFile, plan);
  let told = false;
  for (;;) {
    const go = readGo(goFile);
    if (go !== null) return go;
    if (!told && plan.wholeSuite) {
      told = true;
      onWait();
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** The report's note on where the run ran (the board records the same in its report). */
export function slotNote(go) {
  const waited = Math.round(go.queuedMs / 60_000);
  const slot = go.slot === "whole-suite" ? "the whole-suite slot" : "a test slot";
  const workers = go.workers === null ? "" : ` on ${go.workers} worker(s)`;
  return `Ran in ${slot}${workers}${waited > 0 ? `, after waiting ${waited} min for it` : ""}.`;
}

import { Effect } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { type SyncResult, type SyncTrigger, syncBeforeMerge } from "./sync.js";

/* AFT-561: the merge queue's base sync waits for a sync of the project already in flight. */

const scripted = (results: ReadonlyArray<SyncResult>) => {
  const calls: SyncTrigger[] = [];
  let i = 0;
  const syncProject = (_projectId: string, trigger: SyncTrigger) =>
    Effect.sync(() => {
      calls.push(trigger);
      return results[Math.min(i++, results.length - 1)]!;
    });
  return { calls, syncProject };
};

const inFlight: SyncResult = { kind: "busy", fetch: "skipped" };
const synced: SyncResult = { kind: "synced", fetch: "ok", oldSha: "a".repeat(40), newSha: "b".repeat(40) };

describe("AFT-561: syncBeforeMerge", () => {
  test("another sync in flight: waits and syncs again, so the attempt never uses the base from before it", async () => {
    const s = scripted([inFlight, inFlight, synced]);
    await Effect.runPromise(syncBeforeMerge(s.syncProject, "p1"));
    expect(s.calls).toEqual(["merge", "merge", "merge"]);
  });

  test("one sync when nothing else runs; skipped (no remote, sync off) is not retried", async () => {
    const s = scripted([{ kind: "skipped", fetch: "no-remote" as never, reason: "not on its upstream branch" }]);
    await Effect.runPromise(syncBeforeMerge(s.syncProject, "p1"));
    expect(s.calls).toEqual(["merge"]);
  });

  test("gives up waiting after its limit (the final --ff-only still guards the move)", async () => {
    const s = scripted([inFlight]);
    await Effect.runPromise(syncBeforeMerge(s.syncProject, "p1", 0));
    expect(s.calls).toEqual(["merge"]);
  });
});

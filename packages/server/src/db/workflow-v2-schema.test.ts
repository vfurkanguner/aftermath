import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { dbLayer } from "./client.js";
import * as Projects from "./projects.js";
import * as Cards from "./cards.js";
import * as AttestationDb from "./check-attestations.js";
import * as SlotDb from "./worktree-slots.js";
import * as StackDb from "./card-stacks.js";
import * as TelemetryDb from "./ci-step-telemetry.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-v2-db-"));
  dirs.push(dir);
  return dir;
};

describe("workflow v2.1 DB migrations (0102–0105)", () => {
  it("supports CRUD, atomic slot claims (B2), newer-failure invalidation (B3), and FK cascades/triggers (M8)", async () => {
    const dataDir = freshDir();
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const project = yield* Projects.insertOrGet({ name: "demo", path: join(dataDir, "repo") });
        const c1 = yield* Cards.insert({
          id: "card-1",
          projectId: project.id,
          column: "todo",
          rank: "a0",
          title: "Card 1",
          description: "d1",
          agent: "claude",
          model: "claude-sonnet",
          permissionMode: "auto",
          accountId: "default",
        });
        const c2 = yield* Cards.insert({
          id: "card-2",
          projectId: project.id,
          column: "todo",
          rank: "a1",
          title: "Card 2",
          description: "d2",
          agent: "claude",
          model: "claude-sonnet",
          permissionMode: "auto",
          accountId: "default",
        });

        // 0102: check_attestations + B3 newer failure invalidates older pass
        yield* AttestationDb.recordAttestation({
          id: "a1",
          projectId: project.id,
          cardId: c1.id,
          treeSha: "tree1",
          baseSha: "main1",
          checkId: "unit",
          inputsHash: "in1",
          envFingerprint: "env1",
          status: "passed",
          durationMs: 450,
          summary: "ok",
          createdAt: "2026-12-26T01:00:00.000Z",
        });
        expect(
          (
            yield* AttestationDb.findMatchingPass({
              projectId: project.id,
              treeSha: "tree1",
              checkId: "unit",
              inputsHash: "in1",
              envFingerprint: "env1",
            })
          )?.id,
        ).toBe("a1");

        // Newer failure on exact same tree MUST beat stale pass (B3)!
        yield* AttestationDb.recordAttestation({
          id: "a2",
          projectId: project.id,
          cardId: c1.id,
          treeSha: "tree1",
          baseSha: "main1",
          checkId: "unit",
          inputsHash: "in1",
          envFingerprint: "env1",
          status: "failed",
          durationMs: 500,
          summary: "flaky fail",
          createdAt: "2026-12-26T01:05:00.000Z",
        });
        expect(
          yield* AttestationDb.findMatchingPass({
            projectId: project.id,
            treeSha: "tree1",
            checkId: "unit",
            inputsHash: "in1",
            envFingerprint: "env1",
          }),
        ).toBeNull();

        // 0103: worktree_slots atomic claim (B2) & card-delete release trigger (M8)
        yield* SlotDb.upsertSlot({
          slotId: `${project.id}:slot-1`,
          projectId: project.id,
          path: join(dataDir, "slot-1"),
          state: "idle",
          cardId: null,
          baseSha: "main1",
          depsHash: "d1",
          portBase: 41_000,
          lastUsedAt: "2026-12-26T01:00:00.000Z",
        });
        const [claim1, claim2] = yield* Effect.all(
          [
            SlotDb.claimIdleSlot({ projectId: project.id, cardId: c1.id, at: "2026-12-26T01:01:00.000Z" }),
            SlotDb.claimIdleSlot({ projectId: project.id, cardId: c2.id, at: "2026-12-26T01:01:00.000Z" }),
          ],
          { concurrency: 2 },
        );
        // Exactly ONE of the two concurrent claims may win the single idle slot!
        const winners = [claim1, claim2].filter((x) => x !== null);
        expect(winners).toHaveLength(1);
        const ownerCardId = winners[0]!.cardId!;

        // 0104: card_stacks
        yield* StackDb.upsertStackEntry({
          cardId: c2.id,
          projectId: project.id,
          parentCardId: c1.id,
          parentSyncedSha: "sha1",
          stackRootId: c1.id,
          updatedAt: "2026-12-26T01:00:00.000Z",
        });
        expect((yield* StackDb.listChildren(c1.id)).map((x) => x.cardId)).toEqual([c2.id]);

        // Deleting the card owning a busy slot MUST trigger release to `idle` (M8)
        yield* sql`DELETE FROM cards WHERE id = ${ownerCardId}`;
        const slotsAfterCardDelete = yield* SlotDb.listSlots(project.id);
        expect(slotsAfterCardDelete[0]?.state).toBe("idle");
        expect(slotsAfterCardDelete[0]?.cardId).toBeNull();

        // 0105: ci_step_telemetry
        yield* TelemetryDb.recordStepTelemetry({
          id: "t1",
          projectId: project.id,
          cardId: null,
          runKind: "hand-in",
          stepName: "unit",
          wallMs: 1200,
          cpuUserMs: 800,
          cpuSysMs: 120,
          hostLoad: 0.4,
          status: "passed",
          createdAt: "2026-12-26T01:00:00.000Z",
        });
        expect((yield* TelemetryDb.recentPassingSteps(project.id, "unit", 10))[0]?.wallMs).toBe(1200);

        // Deleting the project cascades all 4 v2.1 tables cleanly (M8)
        yield* sql`DELETE FROM projects WHERE id = ${project.id}`;
        expect(yield* SlotDb.listSlots(project.id)).toHaveLength(0);
        expect(yield* StackDb.listProjectStacks(project.id)).toHaveLength(0);
        expect(yield* TelemetryDb.recentPassingSteps(project.id, "unit", 10)).toHaveLength(0);
      }).pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped),
    );
  });
});

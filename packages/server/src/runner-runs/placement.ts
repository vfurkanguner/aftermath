import {
  BRANCH_PREFIX,
  type CardRunKind,
  columnPlacementOf,
  type Machine,
  PLACEMENT_COPY,
  type PlacementCandidate,
  type ProjectPlacement,
  pickRunPlace,
  placementColumnForRun,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import type { RunPlacementAnswer } from "../kanban/engine.js";
import type { RunnerAssignment, RunnerRouter } from "./adapter.js";

/*
 * Runner runs (AFT-630): the board's placement hook (`KanbanEngine.setRunPlacement`). A run's
 * column (Implement for implement, fix and resume runs; Review for reviews) states which machines
 * may run it (AFT-627); this picks one now and, for a runner, routes the card thread's next turn
 * there. The default (this Mac only) is answered without reading anything else.
 */

/** A Machines row as the matcher sees it: reachable when it is this Mac or its link is up. */
export const candidateOf = (m: Machine): PlacementCandidate => ({
  id: m.id,
  name: m.name,
  isThisMac: m.kind === "this-mac",
  reachable: m.kind === "this-mac" || m.route !== null,
  capabilities: m.capabilities,
});

/** What the card's run needs of its project and worktree to go to a runner (none: it runs here). */
export interface RunContext {
  readonly projectRoot: string;
  readonly projectName: string;
  readonly cardKey: string;
  readonly title: string;
  readonly description: string;
  readonly worktreeBranch: string;
  readonly baseSha: string | null;
  readonly repo: { readonly rootCommits: readonly string[]; readonly originUrl: string | null };
}

export const RUN_PLACEMENT_COPY = {
  briefing: "This run continues a card whose earlier conversation is on another machine. The card's task:",
  wait: "No machine can run the {column} column now. {reasons}",
} as const;

export const makeRunPlacement = (deps: {
  readonly placement: (projectId: string) => Effect.Effect<ProjectPlacement, unknown>;
  readonly machines: Effect.Effect<readonly Machine[]>;
  readonly router: RunnerRouter;
  readonly context: (p: { readonly projectId: string; readonly cardId: string }) => Effect.Effect<Option.Option<RunContext>>;
}) =>
  (p: { readonly projectId: string; readonly cardId: string; readonly kind: CardRunKind; readonly threadId: string; readonly columnDefId?: string | null }): Effect.Effect<RunPlacementAnswer> =>
    Effect.gen(function* () {
      // A runner that holds this card's work from a lost run gives it back before any run starts
      // here or there (else this run would start from a branch missing that work). Only read here
      // (this runs under the board's lock): the taking back runs in the background.
      const machineIds = yield* deps.machines.pipe(
        Effect.map((ms) => new Set(ms.map((m) => m.id))),
        Effect.orElseSucceed(() => null),
      );
      const held = yield* deps.router.held(p.cardId, machineIds);
      if (held._tag === "held") return { where: "wait", text: held.text } as const;
      const column = placementColumnForRun(p.kind);
      if (column === null || column === "test" || column === "merge") return { where: "local" } as const;
      const placement = yield* deps.placement(p.projectId).pipe(Effect.option);
      if (Option.isNone(placement)) return { where: "local" } as const;
      const col = columnPlacementOf(placement.value, column, p.columnDefId);
      if (col.scope === "this-mac") return { where: "local" } as const;
      const machines = (yield* deps.machines).filter((m) => m.connected);
      const place = pickRunPlace(col, machines.map(candidateOf), deps.router.busy());
      if (place.where === "local") return { where: "local" } as const;
      if (place.where === "wait") {
        const text = RUN_PLACEMENT_COPY.wait.replace("{column}", PLACEMENT_COPY.columns[column]).replace("{reasons}", place.reasons.join(". "));
        return { where: "wait", text } as const;
      }
      const ctx = yield* deps.context({ projectId: p.projectId, cardId: p.cardId });
      // A card with no worktree of its own (nothing to hand over) runs here.
      if (Option.isNone(ctx) || !ctx.value.worktreeBranch.startsWith(BRANCH_PREFIX)) return { where: "local" } as const;
      const c = ctx.value;
      const assignment: RunnerAssignment = {
        cardId: p.cardId,
        // A fix's prompt is the findings: the card's task goes with it (the conversation stays here).
        briefing: p.kind === "fix" ? `${RUN_PLACEMENT_COPY.briefing}\n\n# ${c.title}\n\n${c.description}` : null,
        machineId: place.machineId,
        machineName: place.name,
        column,
        cardKey: c.cardKey,
        title: c.title,
        projectRoot: c.projectRoot,
        slug: c.worktreeBranch.slice(BRANCH_PREFIX.length),
        baseSha: c.baseSha,
        repo: { name: c.projectName, rootCommits: c.repo.rootCommits, originUrl: c.repo.originUrl },
      };
      deps.router.assign(p.threadId, assignment);
      return { where: "runner", release: () => deps.router.clear(p.threadId) } as const;
    });

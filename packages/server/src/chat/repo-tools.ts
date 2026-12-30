import { ADD_REPO_TOOL_NAME, REPOS_SERVER_NAME, type TurnToolServer } from "@aftermath/contracts";
import { Effect } from "effect";
import { ok, refused, word } from "../panel/tool-input.js";
import type { TurnToolsProvider } from "./chat-service.js";

/*
 * `add_repo`: the agent asks to change one more of the project's repositories. The approval gate asks
 * the owner every time, whatever the thread's mode; a yes makes this thread's own worktree there.
 */

export interface RepoToolsDeps {
  /** Makes the thread's worktree in the repository; the words the agent reads. */
  readonly add: (threadId: string, repoId: string) => Effect.Effect<{ readonly path: string }, unknown>;
}

export const REPO_TOOL_COPY = {
  unknown: (names: ReadonlyArray<string>) => `repo must be one of: ${names.join(", ")}.`,
  failed: "That repository could not be added to the thread.",
  added: (name: string, path: string, sandboxed: boolean) =>
    `${name} is part of this thread now, checked out on its branch at ${path}. Read and change files there by their full paths.` +
    (sandboxed ? " Shell commands can write there from the next message on; until then use your file tools." : ""),
} as const;

export const repoToolsProvider =
  (deps: RepoToolsDeps): TurnToolsProvider =>
  (turn) => {
    const more = turn.moreRepos ?? [];
    if (more.length === 0 || turn.caller === "remote-non-owner" || turn.cardTurn || turn.unattended) return [];
    const names = more.map((r) => r.name);
    const server: TurnToolServer = {
      name: REPOS_SERVER_NAME,
      tools: [
        {
          name: ADD_REPO_TOOL_NAME,
          description:
            `Ask the owner to let this thread change one more of the project's repositories: ${names.join(", ")}. ` +
            "Call it when the work needs a change there, before you touch that repository. They answer on a card.",
          params: [
            { name: "repo", description: "The repository.", required: true, values: names },
            { name: "why", description: "Why the work needs it, in one short plain sentence.", required: true },
          ],
          call: (input) => {
            const repo = more.find((r) => r.name === word(input, "repo"));
            if (repo === undefined) return Effect.succeed(refused(REPO_TOOL_COPY.unknown(names)));
            return deps.add(turn.threadId, repo.id).pipe(
              Effect.map(({ path }) => ok(REPO_TOOL_COPY.added(repo.name, path, turn.sandboxed))),
              Effect.catchCause(() => Effect.succeed(refused(REPO_TOOL_COPY.failed))),
            );
          },
        },
      ],
    };
    return [server];
  };

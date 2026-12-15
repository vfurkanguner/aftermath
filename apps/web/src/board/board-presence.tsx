import type { BoardSharing as CloudBoardSharing } from "@aftermath/contracts";
import { Avatar } from "@/components/ui/avatar";
import { Icon } from "@/components/ui/icon";
import { useBoardSharing as useCloudBoardSharing } from "@/data/board-sharing";

/*
 * UI v2, Goal 3 "Shared board", card 2: the board header says where the board lives and who works
 * on it (screens V2BoardShared and V2BoardLocal). A shared board:
 * a "Shared board" badge, the members' avatars and "4 people · 5 agents". A local board: "Local
 * board · only you". A board is shared once it is shared to an organization (Share board…) or
 * joined from the repo (`data/board-sharing.ts`); its people are the organization's members.
 */

/** A person on a shared board. */
export interface BoardMember {
  readonly id: string;
  readonly name: string;
  readonly avatarUrl?: string | null;
}

/** Who works on a shared board: its people and how many agents they bring (when known). */
export interface BoardSharing {
  /** The people shown (the first few); `total` counts them all when there are more. */
  readonly people: readonly BoardMember[];
  readonly total?: number;
  readonly agents?: number;
}

export const PRESENCE_COPY = {
  shared: "Shared board",
  sharedHint: "Lives in Aftermath Cloud, so everyone sees the same board",
  local: "Local board · only you",
  localHint: "Stored on this Mac. Only you and your agents see it",
} as const;

/** The most avatars the header stacks; the count beside them says the rest. */
export const AVATARS_MAX = 4;

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

const peopleOf = (s: BoardSharing): number => Math.max(s.total ?? 0, s.people.length);

/** "4 people · 5 agents" (the header's words); "4 people" while the agents are not known. */
export const presenceText = (s: BoardSharing): string =>
  s.agents === undefined ? plural(peopleOf(s), "person", "people") : `${plural(peopleOf(s), "person", "people")} · ${plural(s.agents, "agent", "agents")}`;

/** "4 people and 5 agents on this board" (what assistive tech hears). */
export const presenceLabel = (s: BoardSharing): string =>
  s.agents === undefined
    ? `${plural(peopleOf(s), "person", "people")} on this board`
    : `${plural(peopleOf(s), "person", "people")} and ${plural(s.agents, "agent", "agents")} on this board`;

/** The header's sharing from the project's: a shared board's organization members; else local (null). */
export const presenceOf = (sharing: CloudBoardSharing | undefined): BoardSharing | null => {
  if (sharing?.mode !== "shared" || sharing.board === null) return null;
  const people = sharing.board.members.map((email) => ({ id: email, name: email }));
  return { people, total: sharing.board.people };
};

/** The board's sharing as the header shows it: local (null) until it is shared or joined. */
export const useBoardSharing = (projectId: string): BoardSharing | null => presenceOf(useCloudBoardSharing(projectId));

const badgeClass =
  "inline-flex h-5.5 shrink-0 items-center gap-1.5 rounded-md bg-sidebar-hover px-2 text-ui-xs text-text-muted";

export function BoardPresence({ sharing }: { sharing: BoardSharing | null }) {
  if (sharing === null) {
    return (
      <span
        data-testid="board-presence"
        data-scope="local"
        title={PRESENCE_COPY.localHint}
        className={badgeClass}
      >
        <Icon name="computer" size="sm" aria-hidden="true" />
        {/* A row under 80rem keeps the icon; the words go to assistive tech (UI audit: overflow-clipped). */}
        <span className="@max-7xl:sr-only">{PRESENCE_COPY.local}</span>
      </span>
    );
  }
  const shown = sharing.people.slice(0, AVATARS_MAX);
  return (
    <span
      data-testid="board-presence"
      data-scope="shared"
      className="flex min-w-0 shrink-0 items-center gap-3 @max-3xl:gap-2"
    >
      <span title={PRESENCE_COPY.sharedHint} className={badgeClass}>
        <Icon name="cloud" size="sm" aria-hidden="true" />
        <span className="@max-7xl:sr-only">{PRESENCE_COPY.shared}</span>
      </span>
      <span
        data-testid="board-members"
        role="img"
        aria-label={presenceLabel(sharing)}
        className="flex items-center"
      >
        {shown.map((p, i) => (
          <Avatar
            key={p.id}
            name={p.name}
            seed={p.id}
            src={p.avatarUrl}
            size="sm"
            className={i === 0 ? "ring-2 ring-bg" : "-ml-1.75 ring-2 ring-bg"}
          />
        ))}
        <span
          aria-hidden="true"
          className="ml-2 text-ui-sm whitespace-nowrap text-text-muted @max-7xl:hidden"
        >
          {presenceText(sharing)}
        </span>
      </span>
    </span>
  );
}

import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vite-plus/test";
import {
  AVATARS_MAX,
  BoardMembers, BoardPresence,
  type BoardSharing,
  presenceLabel,
  presenceOf,
  presenceText,
} from "./board-presence";

/* UI v2, Shared board card 2: the board header's shared state and people. */

const people = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `u${i}`,
    name: `Person ${String.fromCharCode(65 + i)}`,
  }));
const team: BoardSharing = { people: people(4), agents: 5 };

test("the words: people and agents, singular and plural", () => {
  expect(presenceText(team)).toBe("4 people · 5 agents");
  expect(presenceText({ people: people(1), agents: 1 })).toBe("1 person · 1 agent");
  expect(presenceText({ people: people(2), agents: 0 })).toBe("2 people · 0 agents");
  expect(presenceLabel(team)).toBe("4 people and 5 agents on this board");
});

test("a local board: 'Local project · only you', no avatars", () => {
  const html = renderToStaticMarkup(<BoardPresence sharing={null} />);
  expect(html).toContain('data-scope="local"');
  expect(html).toContain("Local project · only you");
  expect(html).toContain("Stored on this Mac. Only you and your agents see it");
  expect(html).not.toContain("Shared project");
  expect(html).not.toContain('data-slot="avatar"');
});

test("a shared board: the badge, the members' avatars and the count", () => {
  const html = renderToStaticMarkup(<><BoardPresence sharing={team} /><BoardMembers sharing={team} /></>);
  expect(html).toContain('data-scope="shared"');
  expect(html).toContain("Shared project");
  expect(html).toContain("4 people · 5 agents");
  expect(html).toContain('aria-label="4 people and 5 agents on this board"');
  expect(html.match(/data-slot="avatar"/g)).toHaveLength(4);
  expect(html).not.toContain("only you");
});

test("a big team stacks at most AVATARS_MAX avatars; the count says them all", () => {
  const html = renderToStaticMarkup(<><BoardPresence sharing={{ people: people(9), agents: 12 }} /><BoardMembers sharing={{ people: people(9), agents: 12 }} /></>);
  expect(html.match(/data-slot="avatar"/g)).toHaveLength(AVATARS_MAX);
  expect(html).toContain("9 people · 12 agents");
});

test("a local board, or one not read yet, is local in the header", () => {
  expect(presenceOf(undefined)).toBeNull();
  expect(presenceOf({ mode: "local", board: null, offer: null })).toBeNull();
});

test("a shared board: its organization's members, every one counted; no agents count until known", () => {
  const board = { boardId: "b1", orgId: "t1", orgName: "Acme", boardName: "app", remote: "github.com/acme/app", people: 6, members: ["a@x.test", "b@x.test", "c@x.test", "d@x.test"] };
  const s = presenceOf({ mode: "shared", board, offer: null });
  expect(s?.people.map((p) => p.name)).toEqual(board.members);
  expect(presenceText(s!)).toBe("6 people");
  expect(presenceLabel(s!)).toBe("6 people on this board");
  const html = renderToStaticMarkup(<><BoardPresence sharing={s} /><BoardMembers sharing={s} /></>);
  expect(html).toContain('data-scope="shared"');
  expect(html.match(/data-slot="avatar"/g)).toHaveLength(4);
});

import { Option } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { sharedBoardOf } from "../auth/account-client.js";
import {
  boardSharingOf,
  currentJoin,
  joinedRow,
  KEPT_LOCAL_MAX,
  parseJoined,
  parseJoinedAccount,
  parseKeptLocal,
  parseShareOptions,
  sharedBoardFromCreate,
  shareOptionsRow,
  withKeptLocal,
} from "./board-sharing.js";

const REMOTE = "github.com/acme/app";
const acme = { boardId: "b-1", orgId: "t-1", orgName: "Acme", boardName: "app", remote: REMOTE, people: 4, members: ["ada@acme.test", "bob@acme.test"] };
const lab = { boardId: "b-2", orgId: "t-2", orgName: "Lab", boardName: "app", remote: REMOTE, people: 1, members: [] };

describe("board sharing", () => {
  it("a joined board is shared, with no offer and no lookup needed", () => {
    expect(boardSharingOf(acme, [], undefined)).toEqual({ mode: "shared", board: acme, offer: null });
    expect(boardSharingOf(acme, [], [lab])).toEqual({ mode: "shared", board: acme, offer: null });
  });

  it("a join holds only for the account that made it, and only while the organization still lists the board", () => {
    const row = Option.some(joinedRow(acme, "sub-ada"));
    expect(parseJoined(row)).toEqual(acme);
    expect(parseJoinedAccount(row)).toBe("sub-ada");
    expect(parseJoinedAccount(Option.some(JSON.stringify(acme)))).toBeUndefined();
    // Same account: listed, or the lookup could not run (offline): still joined.
    expect(currentJoin(acme, "sub-ada", "sub-ada", [acme, lab])).toEqual({ joined: acme, stale: false });
    expect(currentJoin(acme, "sub-ada", "sub-ada", undefined)).toEqual({ joined: acme, stale: false });
    // Signed out, or another account: local for now, the row kept.
    expect(currentJoin(acme, "sub-ada", undefined, undefined)).toEqual({ joined: null, stale: false });
    expect(currentJoin(acme, "sub-ada", "sub-bob", [lab])).toEqual({ joined: null, stale: false });
    // Left or removed from the team, or the board deleted: the lookup no longer lists it.
    expect(currentJoin(acme, "sub-ada", "sub-ada", [lab])).toEqual({ joined: null, stale: true });
    expect(currentJoin(acme, undefined, "sub-bob", [])).toEqual({ joined: null, stale: true });
    expect(currentJoin(null, undefined, "sub-ada", [acme])).toEqual({ joined: null, stale: false });
  });

  it("a local board offers the first organization board for its remote that was not kept local", () => {
    expect(boardSharingOf(null, [], [acme, lab])).toEqual({ mode: "local", board: null, offer: acme });
    expect(boardSharingOf(null, ["b-1"], [acme, lab])).toEqual({ mode: "local", board: null, offer: lab });
    expect(boardSharingOf(null, ["b-1", "b-2"], [acme, lab]).offer).toBeNull();
    expect(boardSharingOf(null, [], []).offer).toBeNull();
    // Not signed in, no origin, or no answer: no offer.
    expect(boardSharingOf(null, [], undefined)).toEqual({ mode: "local", board: null, offer: null });
  });

  it("reads the Worker's board: the team is the organization; people and a few members for the offer", () => {
    expect(sharedBoardOf({ boardId: "b-1", teamId: "t-1", teamName: "Acme", name: "app", people: 4, members: ["ada@acme.test", "bob@acme.test", 7, ""] }, REMOTE)).toEqual([acme]);
    // An older Worker (no people or members): none shown, nothing made up.
    expect(sharedBoardOf({ boardId: "b-2", teamId: "t-2", teamName: "Lab", name: "app" }, REMOTE)).toEqual([{ ...lab, people: 0 }]);
    expect(sharedBoardOf({ boardId: "b-3", teamId: "t-3" }, REMOTE)).toEqual([]);
    expect(sharedBoardOf(null, REMOTE)).toEqual([]);
  });

  it("reads what it stored, and nothing from a broken row", () => {
    expect(parseJoined(Option.some(JSON.stringify({ ...acme, extra: 1 })))).toEqual(acme);
    // A row written before the board carried its remote and people: those read as empty.
    expect(parseJoined(Option.some(JSON.stringify({ boardId: "b-1", orgId: "t-1", orgName: "Acme", boardName: "app" })))).toEqual({
      boardId: "b-1",
      orgId: "t-1",
      orgName: "Acme",
      boardName: "app",
      remote: "",
      people: 0,
      members: [],
    });
    expect(parseJoined(Option.none())).toBeNull();
    expect(parseJoined(Option.some("{"))).toBeNull();
    expect(parseJoined(Option.some(JSON.stringify({ boardId: "b-1" })))).toBeNull();
    expect(parseKeptLocal(Option.some(JSON.stringify(["b-1", 2, "b-2"])))).toEqual(["b-1", "b-2"]);
    expect(parseKeptLocal(Option.some("nope"))).toEqual([]);
    expect(parseKeptLocal(Option.none())).toEqual([]);
  });

  it("remembers a kept-local board once, newest last, up to the cap", () => {
    expect(withKeptLocal(["b-1", "b-2"], "b-1")).toEqual(["b-2", "b-1"]);
    const many = Array.from({ length: KEPT_LOCAL_MAX }, (_, i) => `b-${i}`);
    const next = withKeptLocal(many, "b-new");
    expect(next).toHaveLength(KEPT_LOCAL_MAX);
    expect(next[0]).toBe("b-1");
    expect(next.at(-1)).toBe("b-new");
  });
});

describe("sharing a board (Share board…)", () => {
  const options = { openToOrg: false, agentPickup: "any", mergeApprovers: "anyone" } as const;

  it("the options are kept for the board they were saved for, and read back only for it", () => {
    const row = Option.some(shareOptionsRow("b-1", options));
    expect(parseShareOptions(row, "b-1")).toEqual(options);
    expect(parseShareOptions(row, "b-2")).toBeUndefined();
    expect(parseShareOptions(Option.none(), "b-1")).toBeUndefined();
    expect(parseShareOptions(Option.some("{nope"), "b-1")).toBeUndefined();
    expect(parseShareOptions(Option.some(JSON.stringify({ boardId: "b-1", openToOrg: true, agentPickup: "all", mergeApprovers: "owner" })), "b-1")).toBeUndefined();
  });

  it("a shared board carries its options; a local one never does", () => {
    expect(boardSharingOf(acme, [], undefined, options)).toEqual({ mode: "shared", board: acme, offer: null, options });
    expect(boardSharingOf(null, [], [lab], options)).toEqual({ mode: "local", board: null, offer: lab });
  });

  it("the Worker's new board, with its people from the lookup when listed, else the sharer alone", () => {
    const body = { board: { boardId: "b-1", teamId: "t-1", teamName: "Acme", name: "app" } };
    expect(sharedBoardFromCreate(body, REMOTE, [lab, acme], "me@acme.test")).toEqual(acme);
    expect(sharedBoardFromCreate(body, REMOTE, undefined, "me@acme.test")).toEqual({
      boardId: "b-1",
      orgId: "t-1",
      orgName: "Acme",
      boardName: "app",
      remote: REMOTE,
      people: 1,
      members: ["me@acme.test"],
    });
    expect(sharedBoardFromCreate({ board: { boardId: "b-1" } }, REMOTE, undefined, undefined)).toBeNull();
    expect(sharedBoardFromCreate(null, REMOTE, undefined, undefined)).toBeNull();
  });
});

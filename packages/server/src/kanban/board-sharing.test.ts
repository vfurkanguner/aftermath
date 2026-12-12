import { Option } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { boardSharingOf, KEPT_LOCAL_MAX, parseJoined, parseKeptLocal, withKeptLocal } from "./board-sharing.js";

const acme = { boardId: "b-1", orgId: "t-1", orgName: "Acme", boardName: "app" };
const lab = { boardId: "b-2", orgId: "t-2", orgName: "Lab", boardName: "app" };

describe("board sharing", () => {
  it("a joined board is shared, with no offer and no lookup needed", () => {
    expect(boardSharingOf(acme, [], undefined)).toEqual({ mode: "shared", board: acme, offer: null });
    expect(boardSharingOf(acme, [], [lab])).toEqual({ mode: "shared", board: acme, offer: null });
  });

  it("a local board offers the first organization board for its remote that was not kept local", () => {
    expect(boardSharingOf(null, [], [acme, lab])).toEqual({ mode: "local", board: null, offer: acme });
    expect(boardSharingOf(null, ["b-1"], [acme, lab])).toEqual({ mode: "local", board: null, offer: lab });
    expect(boardSharingOf(null, ["b-1", "b-2"], [acme, lab]).offer).toBeNull();
    expect(boardSharingOf(null, [], []).offer).toBeNull();
    // Not signed in, no origin, or no answer: no offer.
    expect(boardSharingOf(null, [], undefined)).toEqual({ mode: "local", board: null, offer: null });
  });

  it("reads what it stored, and nothing from a broken row", () => {
    expect(parseJoined(Option.some(JSON.stringify({ ...acme, extra: 1 })))).toEqual(acme);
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

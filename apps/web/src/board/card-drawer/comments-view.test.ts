import type { CardComment } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import {
  authorView,
  bodyParts,
  commentThreads,
  insertMention,
  matchMentions,
  mentionAt,
  mentionOptions,
} from "./comments-view";

const comment = (id: string, parentId: string | null, author: CardComment["author"] = { kind: "owner" }): CardComment => ({
  id,
  parentId,
  author,
  body: id,
  commit: null,
  mentions: [],
  at: "2026-12-13T10:00:00.000Z",
});

describe("comments view", () => {
  test("threads: top comments in order with their replies; an orphan reply stands alone", () => {
    const threads = commentThreads([comment("a", null), comment("b", null), comment("a1", "a"), comment("x1", "gone"), comment("a2", "a")]);
    expect(threads.map((t) => [t.comment.id, t.replies.map((r) => r.id)])).toEqual([
      ["a", ["a1", "a2"]],
      ["b", []],
      ["x1", []],
    ]);
  });

  test("author: an agent with its owner's avatar and role tag; a reviewer; a person; the owner", () => {
    expect(authorView({ kind: "agent", agent: "claude", role: "agent" }, "Furkan")).toEqual({
      name: "Claude",
      tag: "Agent · for Furkan",
      agent: "claude",
      person: "Furkan",
    });
    expect(authorView({ kind: "agent", agent: "claude", role: "reviewer" }, "Furkan").tag).toBe("Reviewer");
    expect(authorView({ kind: "person", name: "Ada" }, "Furkan")).toEqual({ name: "Ada", tag: null, agent: null, person: "Ada" });
    expect(authorView({ kind: "owner" }, "Furkan").name).toBe("Furkan");
  });

  test("mention options: the agent, the reviewer, the owner and people who commented, each once", () => {
    const options = mentionOptions("claude", "Veyis Furkan", [
      comment("a", null, { kind: "person", name: "Ada" }),
      comment("b", null, { kind: "person", name: "Ada" }),
    ]);
    expect(options.map((o) => [o.handle, o.kind])).toEqual([
      ["Claude", "agent"],
      ["reviewer", "reviewer"],
      ["Veyis_Furkan", "person"],
      ["Ada", "person"],
    ]);
    expect(matchMentions(options, "cl").map((o) => o.handle)).toEqual(["Claude"]);
    expect(matchMentions(options, "").length).toBe(4);
  });

  test("the @word at the caret, and inserting a pick", () => {
    expect(mentionAt("hi @Cl", 6)).toEqual({ start: 3, query: "Cl" });
    expect(mentionAt("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionAt("mail a@b", 8)).toBeNull();
    expect(mentionAt("hi @Cl there", 12)).toBeNull();
    expect(insertMention("hi @Cl now", { start: 3, query: "Cl" }, "Claude")).toEqual({ text: "hi @Claude  now", caret: 11 });
  });

  test("body parts: mentions apart from the text; an email is text", () => {
    expect(bodyParts("@Claude look, mail a@b.com and @reviewer.")).toEqual([
      { text: "@Claude", mention: true },
      { text: " look, mail a@b.com and ", mention: false },
      { text: "@reviewer", mention: true },
      { text: ".", mention: false },
    ]);
  });
});

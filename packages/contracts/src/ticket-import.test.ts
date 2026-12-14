import { describe, expect, test } from "vite-plus/test";
import {
  importSummaryText,
  mapTicketPriority,
  mapTicketType,
  ticketKey,
  ticketPlainText,
  ticketUrl,
} from "./ticket-import.js";

describe("ticket import mapping", () => {
  test("Jira priorities; the top level is High (Urgent is the owner's only)", () => {
    expect(mapTicketPriority("jira", "Highest")).toBe("high");
    expect(mapTicketPriority("jira", "High")).toBe("high");
    expect(mapTicketPriority("jira", "Medium")).toBe("medium");
    expect(mapTicketPriority("jira", "Low")).toBe("low");
    expect(mapTicketPriority("jira", "Lowest")).toBe("none");
    expect(mapTicketPriority("jira", "")).toBeUndefined();
    expect(mapTicketPriority("jira", "P9")).toBeUndefined();
  });

  test("Linear priorities, as words or as its numbered export", () => {
    expect(mapTicketPriority("linear", "Urgent")).toBe("high");
    expect(mapTicketPriority("linear", "High")).toBe("high");
    expect(mapTicketPriority("linear", "Medium")).toBe("medium");
    expect(mapTicketPriority("linear", "Low")).toBe("low");
    expect(mapTicketPriority("linear", "No priority")).toBe("none");
    expect(mapTicketPriority("linear", "1 - Urgent")).toBe("high");
  });

  test("types: Jira's issue type, Linear's labels; unknown is not set", () => {
    expect(mapTicketType("jira", "Bug")).toBe("bug");
    expect(mapTicketType("jira", "Story")).toBe("feature");
    expect(mapTicketType("jira", "Epic")).toBe("feature");
    expect(mapTicketType("jira", "Task")).toBe("chore");
    expect(mapTicketType("jira", "Spike")).toBeUndefined();
    expect(mapTicketType("linear", undefined, ["Frontend", "Bug"])).toBe("bug");
    expect(mapTicketType("linear", undefined, ["Feature"])).toBe("feature");
    expect(mapTicketType("linear", undefined, ["Design"])).toBeUndefined();
  });

  test("descriptions become plain text: tags and scripts gone, entities decoded", () => {
    expect(ticketPlainText("<p>Hello <b>you</b></p><script>alert(1)</script><p>a &amp; b &lt;c&gt;</p>")).toBe(
      "Hello you\na & b <c>",
    );
    expect(ticketPlainText("line 1\r\nline 2<br/>line 3")).toBe("line 1\nline 2\nline 3");
    expect(ticketPlainText(undefined)).toBe("");
  });

  test("links: http(s) only; keys: PREFIX-123, case-folded", () => {
    expect(ticketUrl("https://acme.atlassian.net/browse/ATT-1")).toBe("https://acme.atlassian.net/browse/ATT-1");
    expect(ticketUrl("javascript:alert(1)")).toBeUndefined();
    expect(ticketUrl("not a url")).toBeUndefined();
    expect(ticketKey(" att-123 ")).toBe("ATT-123");
    expect(ticketKey("ENG-42")).toBe("ENG-42");
    expect(ticketKey("hello")).toBeNull();
  });

  test("the summary", () => {
    expect(importSummaryText({ added: ["A-1", "A-2"], updated: [], skipped: [] })).toBe("2 added, 0 updated, 0 skipped");
    expect(importSummaryText({ added: [], updated: ["A-1"], skipped: [{ key: "A-3", reason: "already on the board" }] })).toBe(
      "0 added, 1 updated, 1 skipped: A-3 (already on the board)",
    );
  });
});

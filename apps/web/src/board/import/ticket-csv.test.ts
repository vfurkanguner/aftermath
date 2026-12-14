import { readFileSync } from "node:fs";
import { describe, expect, test } from "vite-plus/test";
import { CSV_COPY, detectTracker, parseCsv, parseTicketCsv } from "./ticket-csv";

/* Ticket import: Jira and Linear CSV exports, read in the app (fixtures shaped as the real exports). */

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

describe("CSV", () => {
  test("quoted fields hold commas, quotes and line breaks; CRLF and a BOM are fine", () => {
    expect(parseCsv('﻿a,b\r\n"x, y","say ""hi""\r\nline 2"\r\n')).toEqual([
      ["a", "b"],
      ["x, y", 'say "hi"\r\nline 2'],
    ]);
    expect(parseCsv("a,b\nc,\n")).toEqual([
      ["a", "b"],
      ["c", ""],
    ]);
  });

  test("the tracker from the header row", () => {
    expect(detectTracker(["Summary", "Issue key", "Issue Type"])).toBe("jira");
    expect(detectTracker(["ID", "Team", "Title"])).toBe("linear");
    expect(detectTracker(["Name", "Notes"])).toBeNull();
  });
});

describe("Jira export", () => {
  const parsed = parseTicketCsv(fixture("jira-export.csv"));

  test("every row, its key, title, type and priority mapped", () => {
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.source).toBe("jira");
    expect(parsed.rows.map((r) => [r.key, r.title, r.type, r.priority])).toEqual([
      ["ATT-101", "Login button does nothing on Safari", "bug", "high"],
      ["ATT-102", "Export attendance as PDF", "feature", "medium"],
      ["ATT-103", "Bump the date library", "chore", "none"],
      ["ATT-104", "Investigate flaky sync", undefined, "low"],
    ]);
  });

  test("a quoted multiline description comes whole, as the export wrote it", () => {
    if (!parsed.ok) throw new Error(parsed.error);
    const d = parsed.rows[0]?.ticket.description ?? "";
    expect(d).toContain('2. Click "Sign in"');
    expect(d).toContain("<b>Blocks</b> the release");
    expect(d.split("\n").length).toBeGreaterThan(3);
    expect(parsed.rows[2]?.ticket.description).toBeUndefined();
  });
});

describe("Linear export", () => {
  const parsed = parseTicketCsv(fixture("linear-export.csv"));

  test("every row; type from the labels, Urgent mapped to High", () => {
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.source).toBe("linear");
    expect(parsed.rows.map((r) => [r.key, r.title, r.type, r.priority])).toEqual([
      ["ENG-42", "Crash when opening an empty board", "bug", "high"],
      ["ENG-43", "Keyboard shortcut for New card", "feature", "medium"],
      ["ENG-44", "Tidy the settings copy", undefined, "none"],
    ]);
    expect(parsed.rows[0]?.ticket.labels).toEqual(["Bug", "Desktop"]);
    expect(parsed.rows[0]?.ticket.description).toContain('TypeError: cannot read "rank" of undefined');
  });
});

test("anything else is refused with the reason", () => {
  expect(parseTicketCsv("Name,Notes\nx,y\n")).toEqual({ ok: false, error: CSV_COPY.unknown });
  expect(parseTicketCsv("Summary,Issue key\n")).toEqual({ ok: false, error: CSV_COPY.empty });
});

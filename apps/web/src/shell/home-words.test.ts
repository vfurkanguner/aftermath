import { expect, test } from "vite-plus/test";
import {
  statusPillParts,
  statusPillText,
  terminalRowDetail,
  terminalRowText,
} from "./home-words";

test("statusPillText counts agents at work and threads that need the owner", () => {
  expect(statusPillText(3, 2)).toBe("3 agents at work · 2 need you");
  expect(statusPillText(1, 1)).toBe("1 agent at work · 1 needs you");
  expect(statusPillText(2, 0)).toBe("2 agents at work");
  expect(statusPillText(0, 2)).toBe("2 need you");
  expect(statusPillText(0, 0)).toBeNull();
});

test("statusPillParts splits the pill: the lead part first, the rest after", () => {
  expect(statusPillParts(3, 2)).toEqual(["3 agents at work", "2 need you"]);
  expect(statusPillParts(0, 1)).toEqual(["1 needs you"]);
  expect(statusPillParts(0, 0)).toEqual([]);
});

test("terminalRowText says how many terminal sessions there are, none: no row", () => {
  expect(terminalRowText(1)).toBe("1 session from your terminal");
  expect(terminalRowText(4)).toBe("4 sessions from your terminal");
  expect(terminalRowText(0)).toBeNull();
});

test("terminalRowDetail names the tool and how long ago the newest session wrote", () => {
  expect(terminalRowDetail("1h")).toBe("Claude Code · 1h");
  expect(terminalRowDetail(null)).toBe("Claude Code");
});

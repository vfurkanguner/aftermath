import { expect, test } from "vite-plus/test";
import { isExplicitUrl, matchFiles, toolMatches, urlOf } from "./launcher-search";
import { toolShortcutIndex, toolShortcutLabel } from "./launcher-keys";
import { parsePinned } from "./pin-store";
import { RECENT_MAX, type RecentEntry, withRecent } from "./recent-store";

test("toolMatches: case-insensitive substring; empty matches all", () => {
  expect(toolMatches("Terminal", "term")).toBe(true);
  expect(toolMatches("Terminal", "MIN")).toBe(true);
  expect(toolMatches("Terminal", "  ")).toBe(true);
  expect(toolMatches("Browser", "term")).toBe(false);
});

const PATHS = ["src/app.tsx", "src/side/new-tab-page.tsx", "README.md", "docs/app-guide.md", "src/apple/pie.ts"];

test("matchFiles: own name prefix, then name, then path, then subsequence", () => {
  expect(matchFiles(PATHS, "app")).toEqual(["src/app.tsx", "docs/app-guide.md", "src/apple/pie.ts"]);
  expect(matchFiles(PATHS, "tab")).toEqual(["src/side/new-tab-page.tsx"]);
  expect(matchFiles(PATHS, "snt")).toEqual(["src/side/new-tab-page.tsx"]);
  expect(matchFiles(PATHS, "readme")).toEqual(["README.md"]);
  expect(matchFiles(PATHS, "zzz")).toEqual([]);
  expect(matchFiles(PATHS, "")).toEqual([]);
});

test("matchFiles: at most `max`", () => {
  expect(matchFiles(PATHS, "s", 2)).toHaveLength(2);
});

test("urlOf: http(s) URLs and bare hosts; not files, words or other schemes", () => {
  expect(urlOf("https://example.com/a")).toBe("https://example.com/a");
  expect(urlOf("localhost:5173/board")).toBe("http://localhost:5173/board");
  expect(urlOf("127.0.0.1:3000")).toBe("http://127.0.0.1:3000/");
  expect(urlOf("example.com")).toBe("https://example.com/");
  expect(urlOf("terminal")).toBeNull();
  expect(urlOf("two words.com")).toBeNull();
  expect(urlOf("file:///etc/passwd")).toBeNull();
  expect(urlOf("javascript://alert(1)")).toBeNull();
  expect(urlOf("")).toBeNull();
});

test("isExplicitUrl: only a scheme, localhost or an IP; a bare name could be a file", () => {
  expect(isExplicitUrl("http://x.dev")).toBe(true);
  expect(isExplicitUrl("localhost:5173")).toBe(true);
  expect(isExplicitUrl("10.0.0.2")).toBe(true);
  expect(isExplicitUrl("readme.md")).toBe(false);
  expect(isExplicitUrl("terminal")).toBe(false);
});

const key = (code: string, mods: Partial<KeyboardEvent> = {}) => ({
  metaKey: true,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  repeat: false,
  isComposing: false,
  code,
  ...mods,
});

test("⌘1…⌘8 pick the cards by physical key; other keys and modifiers do not", () => {
  expect(toolShortcutIndex(key("Digit1"))).toBe(0);
  expect(toolShortcutIndex(key("Digit8"))).toBe(7);
  expect(toolShortcutIndex(key("Digit9"))).toBeNull();
  expect(toolShortcutIndex(key("Digit1", { metaKey: false }))).toBeNull();
  expect(toolShortcutIndex(key("Digit1", { shiftKey: true }))).toBeNull();
  expect(toolShortcutIndex(key("Digit1", { altKey: true }))).toBeNull();
  expect(toolShortcutIndex(key("Digit1", { repeat: true }))).toBeNull();
  expect(toolShortcutIndex(key("KeyK"))).toBeNull();
  expect(toolShortcutLabel(0)).toBe("⌘1");
  expect(toolShortcutLabel(7)).toBe("⌘8");
  expect(toolShortcutLabel(8)).toBeNull();
});

test("parsePinned: known tools once; anything else dropped", () => {
  expect(parsePinned(null)).toEqual([]);
  expect(parsePinned("not json")).toEqual([]);
  expect(parsePinned('{"a":1}')).toEqual([]);
  expect(parsePinned('["terminal","nope","terminal",3,"browser"]')).toEqual(["terminal", "browser"]);
});

const entry = (path: string, at: number): RecentEntry => ({ target: { type: "file", path }, title: path, detail: path, at });

test("withRecent: newest first, a repeat moves up, capped", () => {
  let list: readonly RecentEntry[] = [];
  list = withRecent(list, entry("a", 1));
  list = withRecent(list, entry("b", 2));
  list = withRecent(list, entry("a", 3));
  expect(list.map((e) => `${e.title}@${e.at}`)).toEqual(["a@3", "b@2"]);
  for (let i = 0; i < 10; i += 1) list = withRecent(list, entry(`f${i}`, 10 + i));
  expect(list).toHaveLength(RECENT_MAX);
  expect(list[0]?.title).toBe("f9");
  const tool = withRecent(list, { target: { type: "tool", kind: "terminal" }, title: "zsh", detail: "~", at: 99 });
  expect(tool[0]?.target).toEqual({ type: "tool", kind: "terminal" });
});

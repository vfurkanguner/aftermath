import { expect, test } from "vite-plus/test";
import {
  browserStatus,
  changesStatus,
  deviceKindOf,
  deviceStatus,
  editorStatus,
  hostOf,
  metricsStatus,
  NOTES_STATUS,
  tasksStatus,
  terminalStatus,
} from "./tool-status";

test("terminal: sessions and shell, live with any; plain when none", () => {
  expect(terminalStatus(2, "zsh")).toEqual({ text: "2 sessions · zsh", live: true });
  expect(terminalStatus(1, "bash")).toEqual({ text: "1 session · bash", live: true });
  expect(terminalStatus(1, null)).toEqual({ text: "1 session", live: true });
  expect(terminalStatus(0, "zsh")).toEqual({ text: "No sessions", live: false });
});

test("device: name and kind, live only while it streams", () => {
  expect(deviceKindOf("ios")).toBe("Simulator");
  expect(deviceKindOf("android")).toBe("Emulator");
  expect(deviceStatus({ name: "iPhone 16", platform: "ios", live: true })).toEqual({ text: "iPhone 16 · Simulator", live: true });
  expect(deviceStatus({ name: "Pixel 9", platform: "android", live: false })).toEqual({ text: "Pixel 9 · Emulator", live: false });
  expect(deviceStatus(null)).toEqual({ text: "No device", live: false });
});

test("tasks: running ones live, else progress, else none", () => {
  expect(tasksStatus({ running: 3, done: 1, total: 6 })).toEqual({ text: "3 running", live: true });
  expect(tasksStatus({ running: 0, done: 2, total: 5 })).toEqual({ text: "2 of 5 done", live: false });
  expect(tasksStatus({ running: 0, done: 0, total: 0 })).toEqual({ text: "No tasks", live: false });
  expect(tasksStatus(null)).toEqual({ text: "No tasks", live: false });
});

test("browser: the page's host, none for a blank tab", () => {
  expect(hostOf("http://localhost:5173/board")).toBe("localhost:5173");
  expect(hostOf("not a url")).toBe("not a url");
  expect(browserStatus("http://localhost:5173/board")).toEqual({ text: "localhost:5173", live: false });
  expect(browserStatus("about:blank")).toEqual({ text: "No page open", live: false });
  expect(browserStatus(null)).toEqual({ text: "No page open", live: false });
});

test("editor: files open", () => {
  expect(editorStatus(4).text).toBe("4 files open");
  expect(editorStatus(1).text).toBe("1 file open");
  expect(editorStatus(0).text).toBe("No files open");
});

test("changes: +added −removed · files, with a real minus sign", () => {
  expect(changesStatus({ files: 12, additions: 720, deletions: 5 }).text).toBe("+720 −5 · 12 files");
  expect(changesStatus({ files: 1, additions: 3, deletions: 0 }).text).toBe("+3 −0 · 1 file");
  expect(changesStatus({ files: 0, additions: 0, deletions: 0 }).text).toBe("No changes");
  expect(changesStatus(null).text).toBe("No changes");
});

test("notes: the fixed line", () => {
  expect(NOTES_STATUS).toEqual({ text: "Card and thread notes", live: false });
});

test("metrics: tokens and cost, none before any usage", () => {
  expect(metricsStatus({ inputTokens: 800_000, outputTokens: 12_000, costUsd: 0.86, partial: false }).text).toBe("812k tokens · $0.86");
  expect(metricsStatus({ inputTokens: 900, outputTokens: 100, costUsd: 0.01, partial: true }).text).toBe("1k tokens · ≥ $0.01");
  expect(metricsStatus({ inputTokens: 0, outputTokens: 0, costUsd: null, partial: false }).text).toBe("No usage yet");
  expect(metricsStatus(null).text).toBe("No usage yet");
});

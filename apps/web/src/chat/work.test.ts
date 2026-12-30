import { expect, test } from "vite-plus/test";
import type { PartView } from "@/data/thread-view";
import { segmentParts } from "./segments";
import type { ToolPart } from "./steps";
import { rowWords, workRows } from "./work";

let n = 0;
const tool = (name: string, input: unknown = {}, output: string | null = "ok", isError = false): ToolPart => ({ kind: "tool", toolCallId: `c${++n}`, name, input, output, isError });
const read = (path: string, output: string | null = "ok") => tool("Read", { file_path: path }, output);
const edit = (path: string) => tool("Edit", { file_path: path, old_string: "a", new_string: "b\nc" });
const run = (command: string, output: string | null = "ok", isError = false) => tool("Bash", { command }, output, isError);
const said = (parts: readonly PartView[], running = false): string[] =>
  workRows(segmentParts(parts), running).map((row) => {
    if (row.kind !== "calls") return `${row.kind} ${row.segments.length}`;
    const { label, diff, end, bad } = rowWords(row, !running);
    return [label, diff === undefined ? undefined : `+${diff.added} -${diff.removed}`, end, bad === true ? "bad" : undefined].filter(Boolean).join(" | ");
  });

test("one row for each kind of work, however often the agent went back to it; what runs now is last", () => {
  const parts = [read("/a"), edit("/a"), run("ls"), read("/b"), run("pwd"), edit("/b"), read("/c", null), run("pnpm test", null)];
  expect(said(parts, true)).toEqual(["Read 2 files", "Edited 2 files | +4 -2", "Ran 2 commands", "Reading c", "Running the checks"]);
  // Cut off with its turn.
  expect(said([read("/c", null)])).toEqual(["Reading c | Stopped"]);
});

test("the newest run of the checks counts", () => {
  expect(said([run("pnpm test", "Tests 2 failed | 46 passed", true)])).toEqual(["Ran the checks | 2 did not pass | bad"]);
  expect(said([run("pnpm test", "oh no", true)])).toEqual(["Ran the checks | Did not pass | bad"]);
  expect(said([run("pnpm test", "Tests 2 failed", true), edit("/a"), run("pnpm test", "48 passed")])).toEqual(["Ran the checks | 48 passed", "Edited a | +2 -1"]);
});

test("a failure is said once", () => {
  expect(said([run("./x.sh", "no", true)])).toEqual(["Ran a command | Did not work"]);
  expect(said([run("./x.sh", "no", true), run("ls")])).toEqual(["Ran 2 commands | 1 did not work"]);
  expect(said([tool("Read", { file_path: "/a" }, "no", true)])).toEqual(["Could not read a"]);
});

test("the web and a connected server are one row each; anything else is its own", () => {
  const page = (url: string) => tool("WebFetch", { url });
  expect(said([tool("WebSearch", { query: "x" }), page("https://a"), page("https://a"), page("https://b")])).toEqual(["Searched the web, read 2 pages"]);
  expect(said([page("https://a"), page("https://b")])).toEqual(["Read 2 pages"]);
  expect(said([tool("mcp__linear__get_issue"), tool("mcp__linear__list_issues"), tool("mcp__notion__search")])).toEqual(["Used Linear 2 times", "Notion: search"]);
  expect(said([tool("Skill", { skill: "a" }), tool("Skill", { skill: "b" })])).toEqual(["Used the a skill", "Used the b skill"]);
});

test("thoughts and words on the way are a row each, an empty thought none", () => {
  const thought = (text: string): PartView => ({ kind: "reasoning", partId: `r${++n}`, text });
  const words: PartView = { kind: "text", partId: "t", text: "Found it" };
  expect(said([thought("a"), thought(" "), read("/a"), thought("b"), words])).toEqual(["thoughts 2", "Read a", "said 1"]);
});

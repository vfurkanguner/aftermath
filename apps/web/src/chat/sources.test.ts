import { expect, test } from "vite-plus/test";
import type { PartView } from "@/data/thread-view";
import { segmentParts } from "./segments";
import { turnSources, webWorkText } from "./sources";

let n = 0;
const tool = (name: string, input: unknown, output: string | null = "ok", isError = false): PartView =>
  ({ kind: "tool", toolCallId: `t${n++}`, name, input, output, isError }) as PartView;
const text = (words: string): PartView => ({ kind: "text", partId: `p${n++}`, text: words }) as PartView;
const search = tool(
  "WebSearch",
  { query: "tax" },
  'Web search results for query: "tax"\n\nLinks: [{"title":"Rounding tax","url":"https://www.shop.example/tax/"},{"title":"Never used","url":"https://other.example/x"},{"title":"Bad","url":"javascript:alert(1)"}]\n\nMore.',
);

test("sources: cited pages first, then pages read, never a hit nobody used", () => {
  const parts = [search, tool("WebFetch", { url: "https://ledger.example/totals" }), text("Most round once ([source](https://www.shop.example/tax)).")];
  expect(turnSources(parts)).toEqual([
    { url: "https://www.shop.example/tax/", host: "shop.example", title: "Rounding tax" },
    { url: "https://ledger.example/totals", host: "ledger.example", title: "totals" },
  ]);
});

test("sources: a page that failed, or a link with no web call, is no source", () => {
  expect(turnSources([tool("WebFetch", { url: "https://a.example/x" }, "404", true), text("https://a.example/x")])).toEqual([]);
  expect(turnSources([text("See https://a.example")])).toEqual([]);
});

test("webWorkText: only when the web was all the work", () => {
  const fetch = tool("WebFetch", { url: "https://a.example/x" });
  expect(webWorkText(segmentParts([search, fetch, tool("WebFetch", { url: "https://a.example/y" })]))).toBe("Searched the web, read 2 pages");
  expect(webWorkText(segmentParts([fetch]))).toBe("Read 1 page");
  expect(webWorkText(segmentParts([search]))).toBe("Searched the web");
  expect(webWorkText(segmentParts([search, tool("Bash", { command: "ls" })]))).toBeNull();
  expect(webWorkText([])).toBeNull();
});

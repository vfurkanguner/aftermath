import type { PartView } from "@/data/thread-view";
import type { PartSegment } from "./segments";
import { hostOf, stringField, type ToolPart } from "./steps";

/*
 * The web pages a turn used, from what its calls carry: the pages it opened (`WebFetch`), and the
 * search results its answer links to. A result it only saw in a list is not a source.
 */

export interface WebSource {
  readonly url: string;
  readonly host: string;
  readonly title: string;
}

const isWeb = (part: PartView): part is ToolPart => part.kind === "tool" && (part.name === "WebSearch" || part.name === "WebFetch");
const finished = (part: ToolPart): boolean => part.output !== null && !part.isError;

/** One page, however it was written: no fragment, no slash at the end. */
const keyOf = (url: string): string => url.replace(/#.*$/, "").replace(/\/+$/, "");
const isHttp = (url: string): boolean => /^https?:\/\/[^\s/]+/i.test(url);

/** Claude's search result carries its hits as `Links: [{"title":…,"url":…}, …]`. */
const searchHits = (output: string): { title: string; url: string }[] =>
  [...output.matchAll(/^Links: (\[.*\])$/gm)].flatMap(([, json]) => {
    try {
      const list: unknown = JSON.parse(json!);
      return Array.isArray(list)
        ? list.filter((h): h is { title: string; url: string } => typeof h?.title === "string" && typeof h?.url === "string" && isHttp(h.url))
        : [];
    } catch {
      return [];
    }
  });

/** The turn's sources: pages the answer links to first, in its order, then the others it read. */
export const turnSources = (parts: readonly PartView[]): readonly WebSource[] => {
  const web = parts.filter(isWeb).filter(finished);
  if (web.length === 0) return [];
  const titles = new Map<string, string>();
  const urls = new Map<string, string>();
  for (const hit of web.filter((p) => p.name === "WebSearch").flatMap((p) => searchHits(p.output!))) {
    titles.set(keyOf(hit.url), hit.title);
    urls.set(keyOf(hit.url), hit.url);
  }
  const read: string[] = [];
  for (const p of web) {
    const url = p.name === "WebFetch" ? stringField(p, "url") : undefined;
    if (url === undefined || !isHttp(url)) continue;
    read.push(keyOf(url));
    urls.set(keyOf(url), url);
  }
  const text = parts.map((p) => (p.kind === "text" && p.parent === undefined ? p.text : "")).join("\n");
  const cited = [...text.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)].map((m) => keyOf(m[0].replace(/[.,;:!?]+$/, ""))).filter((k) => urls.has(k));
  return [...new Set([...cited, ...read])].map((key) => {
    const url = urls.get(key)!;
    const host = hostOf(url);
    // A page opened from its address alone is named by where it sits on its site.
    const path = key.replace(/^https?:\/\/[^/]+\/?/i, "");
    return { url, host, title: titles.get(key) ?? (path === "" ? host : decode(path)) };
  });
};

const decode = (path: string): string => {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
};

/** "Searched the web, read 6 pages", when looking on the web is all the work there was; else null. */
export const webWorkText = (work: readonly PartSegment[]): string | null => {
  const calls: PartView[] = [];
  for (const s of work) {
    if (s.kind === "subagent") return null;
    const parts = s.kind === "batch" ? s.parts : [s.part];
    for (const p of parts) {
      if (p.kind === "reasoning" || p.kind === "text") continue;
      if (!isWeb(p)) return null;
      calls.push(p);
    }
  }
  const done = calls.filter(isWeb).filter(finished);
  if (done.length === 0) return null;
  const pages = new Set(done.flatMap((p) => (p.name === "WebFetch" ? [keyOf(stringField(p, "url") ?? "")] : []))).size;
  const read = `read ${pages} ${pages === 1 ? "page" : "pages"}`;
  if (!done.some((p) => p.name === "WebSearch")) return read.charAt(0).toUpperCase() + read.slice(1);
  return pages === 0 ? "Searched the web" : `Searched the web, ${read}`;
};

/*
 * Claude's plan as numbered steps, when it is one: a single top-level numbered list, each step a
 * title and at most a few plain lines, with nothing but a heading before it. Any other plan is
 * drawn as the markdown it is, so nothing the owner approves is ever left out.
 */

export interface PlanStep {
  readonly title: string;
  readonly detail: string;
}

const ITEM = /^(\d+)[.)]\s+(.+)$/;
const HEADING = /^#{1,3}\s+\S/;
const DETAIL_MAX = 200;
/** Markdown a row cannot draw as plain words. */
const RICH = /```|^\s*[|>]|\[[^\]]*\]\(|!\[/;

const plain = (text: string): string => text.replaceAll(/\*\*|__|`/g, "").replaceAll(/\*(\S[^*]*)\*/g, "$1").trim();

export const planSteps = (markdown: string): PlanStep[] | null => {
  const items: { head: string; rest: string[] }[] = [];
  for (const line of markdown.split("\n")) {
    if (line.trim() === "") continue;
    if (RICH.test(line)) return null;
    const item = ITEM.exec(line);
    if (item !== null) {
      if (Number(item[1]) !== items.length + 1) return null;
      items.push({ head: item[2]!, rest: [] });
    } else if (items.length === 0) {
      if (!HEADING.test(line)) return null;
    } else if (/^\s+\S/.test(line)) {
      items.at(-1)!.rest.push(line.trim().replace(/^[-*]\s+/, ""));
    } else return null;
  }
  if (items.length < 2) return null;
  const steps = items.map(({ head, rest }): PlanStep => {
    // "**Title**: detail" and "**Title** — detail" carry both on one line.
    const split = /^\*\*(.+?)\*\*\s*(?:[:.–—-]+\s*)?(.*)$/.exec(head);
    const title = split === null ? head : split[1]!;
    return { title: plain(title).replace(/[:.]$/, ""), detail: plain([split?.[2] ?? "", ...rest].filter((t) => t !== "").join(" · ")) };
  });
  return steps.some((s) => s.detail.length > DETAIL_MAX || s.title.length > DETAIL_MAX) ? null : steps;
};

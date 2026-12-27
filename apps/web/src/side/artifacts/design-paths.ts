/*
 * What becomes of picked paths (`main > li:nth-of-type(2)`) when copies of elements are put right
 * after them: the selection stays on what it was on, before the page is drawn again. Pure.
 */

const LAST = /^(.*?)([a-zA-Z][\w-]*)(?::nth-of-type\((\d+)\))?$/;
interface Step {
  readonly holder: string;
  readonly tag: string;
  readonly place: number;
}
const stepsOf = (path: string): (Step | string)[] => {
  const parts = path.split(" > ");
  return parts.map((part, i) => {
    const m = part.startsWith("#") ? null : LAST.exec(part);
    return m === null ? part : { holder: parts.slice(0, i).join(" > "), tag: m[2]!, place: Number(m[3] ?? 1) };
  });
};

/** The path `by` places further on among its own kind; one by id stays. */
export const pathOn = (path: string, by: number): string => {
  const last = stepsOf(path).at(-1);
  if (last === undefined || typeof last === "string") return path;
  return `${last.holder === "" ? "" : `${last.holder} > `}${last.tag}:nth-of-type(${last.place + by})`;
};

/** Each of these once all of them are copied: itself, and its copy. One by id is found by it still: the first there is. */
export const pathsCopied = (paths: readonly string[]): { readonly own: string; readonly copy: string }[] => {
  const copied = paths.flatMap((p) => {
    const last = stepsOf(p).at(-1);
    return last === undefined || typeof last === "string" ? [] : [last];
  });
  const before = (s: Step): number => copied.filter((c) => c.holder === s.holder && c.tag === s.tag && c.place < s.place).length;
  return paths.map((path) => {
    const own = stepsOf(path)
      .map((s) => {
        if (typeof s === "string") return s;
        const kin = copied.some((c) => c.holder === s.holder && c.tag === s.tag);
        return kin ? `${s.tag}:nth-of-type(${s.place + before(s)})` : path.split(" > ")[s.holder === "" ? 0 : s.holder.split(" > ").length]!;
      })
      .join(" > ");
    return { own, copy: pathOn(own, 1) };
  });
};

import { MATH_SOURCE_MAX_CHARS } from "./constants";

/*
 * Runs after remark-math has parsed `$…$` / `$$…$$`. With single-dollar math on, prose about
 * money ("$5 and $10", "US$ 3 or $4", "$HOME and $PATH") parses as inline math. TeX written on
 * purpose never starts or ends with whitespace inside its dollars, and never starts with a digit
 * and then contains a space, so such a node goes back to the exact text the agent wrote (sliced
 * from the source: remark-math trims one space of padding from the node's value). A math source
 * over MATH_SOURCE_MAX_CHARS is shown as code and never reaches KaTeX.
 */

/** The slice of mdast this step reads (mdast types are not a direct dependency of the app). */
interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  position?: { start?: { offset?: number }; end?: { offset?: number } };
}

const LEADING_DIGIT = /^\d/;
const ANY_SPACE = /\s/;
const EDGE_SPACE = /^\s|\s$/;
const DOLLARS = /^\$+|\$+$/g;

const looksLikeCurrency = (inner: string): boolean =>
  EDGE_SPACE.test(inner) || (LEADING_DIGIT.test(inner) && ANY_SPACE.test(inner));

/** The node's exact source (`$…$` with its padding), or a reconstruction when positions are missing. */
const sourceOf = (node: MdNode, file: string): string => {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (start === undefined || end === undefined || end <= start || end > file.length) return `$${node.value ?? ""}$`;
  return file.slice(start, end);
};

/** A fresh node: the math node's `data` (hName/hChildren) must not carry over. */
const replacement = (node: MdNode, file: string): MdNode | null => {
  const value = node.value ?? "";
  if (node.type === "inlineMath") {
    if (value.length > MATH_SOURCE_MAX_CHARS) return { type: "inlineCode", value, position: node.position };
    const source = sourceOf(node, file);
    if (looksLikeCurrency(source.replace(DOLLARS, ""))) return { type: "text", value: source, position: node.position };
    return null;
  }
  if (node.type === "math" && value.length > MATH_SOURCE_MAX_CHARS) {
    return { type: "code", value, position: node.position };
  }
  return null;
};

const walk = (node: MdNode, file: string): void => {
  const children = node.children;
  if (children === undefined) return;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (child.type === "inlineMath" || child.type === "math") {
      const next = replacement(child, file);
      if (next !== null) children[i] = next;
    } else {
      walk(child, file);
    }
  }
};

/** remark transformer factory: currency-looking inline math back to text, oversized math to code. */
export const remarkCurrencyGuard =
  () =>
  (tree: MdNode, file?: { value?: unknown }): void =>
    walk(tree, typeof file?.value === "string" ? file.value : "");

import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import type { MathPlugin } from "streamdown";
import katexCss from "katex/dist/katex.min.css?raw";
import "./katex-fonts.css";
import { KATEX_MAX_EXPAND, KATEX_MAX_SIZE_EM } from "./constants";
import { remarkCurrencyGuard } from "./currency-guard";

/*
 * The lazy math chunk: remark-math + the currency guard, rehype-katex, and KaTeX's stylesheet.
 * Loaded only by `lazy.ts` when a message contains math delimiters, so none of this (nor the
 * KaTeX CSS) is part of the boot bundle.
 *
 * KaTeX's CSS goes in as text without its @font-face rules (P10-R4): Vite would inline the
 * smallest font as a `data:` URL the CSP refuses. The faces come from `katex-fonts.css` as
 * bundled files instead. Injected once, the first time this chunk loads.
 */

const FONT_FACE_RULE = /@font-face\s*\{[^}]*\}/g;
const KATEX_STYLE_ATTR = "data-am-katex";

const injectKatexStyles = (): void => {
  if (document.head.querySelector(`style[${KATEX_STYLE_ATTR}]`) !== null) return;
  const style = document.createElement("style");
  style.setAttribute(KATEX_STYLE_ATTR, "");
  style.textContent = katexCss.replace(FONT_FACE_RULE, "");
  document.head.append(style);
};
injectKatexStyles();

/** remark-math's attacher, then the currency guard as its transformer (runs on remark-math's nodes). */
function remarkMathGuarded(this: unknown, options: { singleDollarTextMath: boolean }) {
  (remarkMath as (this: unknown, o: typeof options) => undefined).call(this, options);
  return remarkCurrencyGuard();
}

/** The slice of hast the testid marker reads. */
interface HastNode {
  type: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

const classList = (node: HastNode): readonly unknown[] => {
  const value = node.properties?.className;
  return Array.isArray(value) ? value : [];
};

/** A `md-math` span around one rendered formula, so the testid holds its `.katex`. */
const mathWrapper = (formula: HastNode): HastNode & { tagName: string } => ({
  type: "element",
  tagName: "span",
  properties: { dataTestid: "md-math" },
  children: [formula],
});

/**
 * `md-math` wraps each rendered formula (it holds the `.katex`; a display formula is wrapped
 * outside its `.katex-display`, so KaTeX's `.katex-display > .katex` centring rule still applies),
 * `md-math-error` marks a formula KaTeX could not parse.
 */
const markMath = (node: HastNode): void => {
  const children = node.children ?? [];
  for (const [i, child] of children.entries()) {
    if (child.type !== "element") continue;
    const classes = classList(child);
    if (classes.includes("katex-display") || classes.includes("katex")) {
      children[i] = mathWrapper(child);
      continue;
    }
    if (classes.includes("katex-error")) {
      child.properties = { ...child.properties, dataTestid: "md-math-error" };
      continue;
    }
    markMath(child);
  }
};

/** rehype-katex, then the testid marker. Runs after Streamdown's sanitize step, so the marks survive. */
function rehypeKatexMarked(this: unknown, options: Record<string, unknown>) {
  const transform = (rehypeKatex as (this: unknown, o: typeof options) => (tree: never, file: never) => undefined).call(
    this,
    options,
  );
  return (tree: HastNode, file: unknown): void => {
    transform(tree as never, file as never);
    markMath(tree);
  };
}

/** Streamdown's math plugin: single-dollar math with the currency guard, KaTeX non-throwing and untrusted. */
export const makeMathPlugin = (): MathPlugin => ({
  name: "katex",
  type: "math",
  remarkPlugin: [remarkMathGuarded, { singleDollarTextMath: true }],
  rehypePlugin: [
    rehypeKatexMarked,
    {
      throwOnError: false,
      errorColor: "var(--color-danger)",
      strict: "ignore",
      trust: false,
      maxExpand: KATEX_MAX_EXPAND,
      maxSize: KATEX_MAX_SIZE_EM,
      output: "htmlAndMathml",
    },
  ],
});

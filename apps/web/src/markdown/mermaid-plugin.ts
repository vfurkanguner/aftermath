import mermaid from "mermaid";
import type { DiagramPlugin } from "streamdown";
import { MERMAID_IDLE_TIMEOUT_MS, MERMAID_SVG_CACHE_MAX, mermaidThemeVariables } from "./constants";
import { countMermaidRender } from "./diagnostics";

/*
 * The lazy mermaid chunk. Loaded only by `lazy.ts` when a message holds a ```mermaid fence.
 *
 * - Initialized once, `securityLevel: "strict"`, and the keys an init directive or front matter
 *   could use to loosen it (or restyle the app, or fetch a stylesheet) are in `secure`, so a
 *   diagram cannot change them. No icon packs are registered and the font is the app's own.
 * - Diagrams are inert: they never fetch (not even 127.0.0.1, which the CSP's img-src allows)
 *   and never link (a link would reach `shell.openExternal` past link safety). mermaid 12.4's
 *   strict level does not give that on its own (chunk-QDWOWVBQ.mjs:5510-5535: label text only
 *   loses <script>/<style>; chunk-GZTWQ64R.mjs:2936 sets an `@{ img }` shape's <image href>;
 *   `click … "url"` keeps the url, chunk-OWCVCYLK.mjs:142-151). So three layers:
 *     1. `dompurifyConfig` (also in `secure`) forbids img/image/a and src/href in labels before
 *        mermaid inserts them into its temporary node;
 *     2. a source using images, icons, links, clicks, url(), image functions, @import, an init
 *        directive, front matter or any backslash is refused before render (REFUSED_SOURCE; a
 *        fetch would fire during the render, so it cannot be cleaned afterwards);
 *     3. the finished SVG is filtered in an inert DOMParser document: no <a> (children kept),
 *        <image>, <img>, no on* attribute, no href other than a local #id; any attribute whose
 *        value has a backslash, a non-local url() or an image function is dropped, and CSS rules
 *        with a backslash are dropped, @import removed, url()/image-set()/cross-fade()/image()
 *        neutralised — the filter never relies on reading a literal `url(`.
 * - One render at a time, each started at idle (`requestIdleCallback` with a timeout).
 * - Render ids are unique per call (`am-mermaid-<fnv1a(source)>-<counter>`), so two diagrams with
 *   one source never share a temporary node; the id is returned as `token` so each mounted copy
 *   can re-id the SVG (`mermaid-block.tsx`).
 * - Whatever mermaid leaves in `document.body` (a rejected render leaves `#d<id>`) is removed in
 *   `finally`.
 * - Results are kept in an LRU of MERMAID_SVG_CACHE_MAX by source hash, so a virtualized turn
 *   that remounts shows its diagram at once, without a second render.
 *
 * Streamdown's own DiagramPlugin path renders while a message is still streaming (spike S2), so
 * this plugin is not handed to Streamdown: `mermaid-block.tsx` calls `renderQueued` itself, only
 * once its turn has finished.
 */

/** A rendered diagram: its inert SVG and the id token every internal id is built from. */
export interface RenderedDiagram {
  svg: string;
  token: string;
}

export type MermaidOutcome =
  | ({ kind: "rendered" } & RenderedDiagram)
  | { kind: "error"; message: string }
  | { kind: "cancelled" };

export interface RenderRequest {
  /** True while the requesting block's turn is still open (counted, must never be true). */
  isStreaming: () => boolean;
  /** True once the requesting block unmounted or its source changed. */
  cancelled: () => boolean;
}

/** Streamdown's DiagramPlugin shape plus Aftermath's queued, cached render. */
export interface AftermathDiagramPlugin extends DiagramPlugin {
  /** The cached diagram for this exact source, if it rendered before. */
  cached(source: string): RenderedDiagram | undefined;
  /** Queue one render: idle-started, one at a time, cached by source. */
  renderQueued(source: string, request: RenderRequest): Promise<MermaidOutcome>;
}

/** Inline formatting a label may keep. */
const LABEL_TAGS = [
  "b", "i", "em", "strong", "u", "s", "del", "ins", "mark", "small", "sub", "sup",
  "br", "span", "div", "p", "code", "ul", "ol", "li",
] as const;

export const REFUSED_SOURCE_COPY = "Images and links are not rendered in diagrams.";

/**
 * Source constructs that fetch, link or reconfigure (refused outright, P10-R12): an
 * `@{ img: … }` / `@{ icon: … }` shape, `click`, `link`/`links` (class and sequence diagrams),
 * C4's `$link=`, a raw <img>, url(), image-set() / -webkit-image-set(), cross-fade(), image(),
 * @import, any `%%{…}%%` init directive and YAML front matter (they carry config, and JSON
 * escapes can hide anything in them), and a backslash on ANY line: a CSS escape (`\75 rl(`) can
 * spell url() in a style, classDef, linkStyle, a quadrant point's style or a label, and the
 * request would fire during mermaid's render, before any filter could run.
 */
const REFUSED_SOURCE = [
  /@\{[^}]*\b(img|icon)\s*:/i,
  /^\s*(click|links?)\b/im,
  /\$link\s*=/i,
  /<\s*img\b/i,
  // CSS function tokens: no whitespace before "(" (a space makes it not a function), so a label
  // like "Upload image (png)" renders; escapes are refused by the backslash rule below.
  /url\(/i,
  /image-set\(/i,
  /cross-fade\(/i,
  /(?<![\w-])image\(/i,
  /@import/i,
  /%%\s*\{/,
  /^\s*---\s*$/m,
  /\\/,
] as const;

const refused = (source: string): boolean => REFUSED_SOURCE.some((rule) => rule.test(source));

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const HEX = 16;

/** FNV-1a, 32 bit, as hex. */
const fnv1a = (text: string): string => {
  let hash = FNV_OFFSET;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, FNV_PRIME);
  }
  return (hash >>> 0).toString(HEX);
};

/** The theme Mermaid was last set up for (`<html data-theme>`): a theme switch sets it up again. */
let initializedTheme: string | null = null;
const currentTheme = (): string => document.documentElement.dataset.theme ?? "";

/** A diagram's cache key: its source in the current theme (each theme draws its own colours). */
const keyOf = (source: string): string => fnv1a(`${currentTheme()}\n${source}`);

const initialize = (): void => {
  const theme = currentTheme();
  if (initializedTheme === theme) return;
  initializedTheme = theme;
  const root = getComputedStyle(document.documentElement);
  const defaults = mermaid.mermaidAPI.defaultConfig.secure ?? [];
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    themeVariables: mermaidThemeVariables((token) => root.getPropertyValue(token)),
    // §7.8 has no font token; the body's computed family is the app's UI font (F29).
    fontFamily: getComputedStyle(document.body).fontFamily,
    // A parse error rejects the render; mermaid must not draw its own error SVG into the page.
    suppressErrorRendering: true,
    // Label text: an allowlist of inline formatting with no attribute but `class`, so nothing a
    // label holds can load (img, image, video poster, srcset, style url()…) in mermaid's
    // temporary node, which sits in the live document.
    dompurifyConfig: {
      ALLOWED_TAGS: [...LABEL_TAGS],
      ALLOWED_ATTR: ["class"],
      FORBID_TAGS: ["img", "image", "a", "style", "video", "audio", "picture", "source", "input"],
      FORBID_ATTR: ["src", "href", "xlink:href", "srcset", "poster", "style", "background", "data"],
    },
    secure: [
      ...new Set([
        ...defaults,
        "securityLevel",
        "theme",
        "themeVariables",
        "themeCSS",
        "startOnLoad",
        "dompurifyConfig",
      ]),
    ],
  });
};

const DROP_TAGS = new Set(["image", "img", "script", "iframe", "object", "embed", "audio", "video", "link", "meta"]);
const HREF_ATTRS = new Set(["href", "xlink:href", "src", "srcset", "action", "formaction"]);
const EXTERNAL_URL = /url\(\s*(?!['"]?\s*#)[^)]*\)/gi;
const IMPORT_RULE = /@import[^;]*;?/gi;
/** CSS functions that fetch an image without a literal `url(`; renamed so the value is invalid. */
const FETCHING_FN = /(?:-webkit-)?image-set\(|cross-fade\(|(?<![\w-])image\(/gi;
/** A CSS rule containing a backslash (an escape can spell url() or image-set()). */
const ESCAPED_RULE = /[^{}]*\{[^{}]*\\[^{}]*\}/g;

/** A CSS text with nothing left that fetches: escaped rules dropped, @import and urls neutralised. */
const inertCss = (css: string): string =>
  css.replace(ESCAPED_RULE, "").replace(IMPORT_RULE, "").replace(EXTERNAL_URL, "none").replace(FETCHING_FN, "invalid(");

const fetches = (value: string): boolean => {
  const hit = value.includes("\\") || EXTERNAL_URL.test(value) || FETCHING_FN.test(value);
  EXTERNAL_URL.lastIndex = 0;
  FETCHING_FN.lastIndex = 0;
  return hit;
};

const isLocalRef = (value: string): boolean => value.trim().startsWith("#");

/** The SVG with every fetching or linking construct removed, parsed in an inert document. */
const inertSvg = (svg: string): string => {
  const doc = new DOMParser().parseFromString(svg, "text/html");
  const root = doc.body.querySelector("svg");
  if (root === null) return "";
  for (const el of [...root.querySelectorAll("*")]) {
    const tag = el.localName.toLowerCase();
    if (DROP_TAGS.has(tag)) {
      el.remove();
      continue;
    }
    if (tag === "a") {
      el.replaceWith(...el.childNodes);
      continue;
    }
    if (tag === "style") {
      el.textContent = inertCss(el.textContent ?? "");
      continue;
    }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) el.removeAttribute(attr.name);
      else if (HREF_ATTRS.has(name) && !isLocalRef(attr.value)) el.removeAttribute(attr.name);
      // Any value with a backslash, a non-local url() or an image function is dropped whole:
      // the filter does not try to read CSS escapes.
      else if (fetches(attr.value)) el.removeAttribute(attr.name);
    }
  }
  for (const attr of [...root.attributes]) {
    if (attr.name.toLowerCase().startsWith("on")) root.removeAttribute(attr.name);
  }
  return root.outerHTML;
};

/** Least-recently-used diagram cache: Map insertion order, a hit moves to the end. */
const cache = new Map<string, { source: string } & RenderedDiagram>();

const cacheGet = (key: string, source: string): RenderedDiagram | undefined => {
  const entry = cache.get(key);
  if (entry === undefined || entry.source !== source) return undefined;
  cache.delete(key);
  cache.set(key, entry);
  return { svg: entry.svg, token: entry.token };
};

const cachePut = (key: string, source: string, diagram: RenderedDiagram): void => {
  cache.delete(key);
  cache.set(key, { source, ...diagram });
  while (cache.size > MERMAID_SVG_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
};

const idle = (): Promise<void> =>
  new Promise((resolve) => {
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(() => resolve(), { timeout: MERMAID_IDLE_TIMEOUT_MS });
    } else {
      window.setTimeout(resolve, 0);
    }
  });

/** Removes a node mermaid left directly in `document.body` under one of this render's ids. */
const removeStray = (id: string): void => {
  const node = document.getElementById(id);
  if (node !== null && node.parentElement === document.body) node.remove();
};

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "The diagram could not be rendered.";

let renderCounter = 0;
/** The queue's tail: each render starts after the previous one settled. */
let tail: Promise<unknown> = Promise.resolve();

const runRender = async (source: string, key: string, request: RenderRequest): Promise<MermaidOutcome> => {
  if (request.cancelled()) return { kind: "cancelled" };
  await idle();
  if (request.cancelled()) return { kind: "cancelled" };
  // A duplicate queued behind the first render of the same source.
  const hit = cacheGet(key, source);
  if (hit !== undefined) return { kind: "rendered", ...hit };
  initialize();
  renderCounter += 1;
  const id = `am-mermaid-${key}-${renderCounter}`;
  countMermaidRender(request.isStreaming());
  try {
    const { svg } = await mermaid.render(id, source);
    const diagram = { svg: inertSvg(svg), token: id };
    cachePut(key, source, diagram);
    return { kind: "rendered", ...diagram };
  } catch (cause) {
    return { kind: "error", message: errorMessage(cause) };
  } finally {
    removeStray(id);
    removeStray(`d${id}`);
    removeStray(`i${id}`);
  }
};

const renderQueued = (source: string, request: RenderRequest): Promise<MermaidOutcome> => {
  if (refused(source)) return Promise.resolve({ kind: "error", message: REFUSED_SOURCE_COPY });
  const key = keyOf(source);
  const hit = cacheGet(key, source);
  if (hit !== undefined) return Promise.resolve({ kind: "rendered", ...hit });
  const job = tail.then(() => runRender(source, key, request));
  tail = job.catch(() => undefined);
  return job;
};

/** The one plugin object (stable identity for every consumer once loaded). */
export const mermaidPlugin: AftermathDiagramPlugin = {
  name: "mermaid",
  type: "diagram",
  language: "mermaid",
  getMermaid: () => {
    initialize();
    // Rendering goes through the queue; `initialize` is a no-op so nobody can lower securityLevel.
    return {
      initialize: () => undefined,
      render: async (_id: string, source: string) => {
        const outcome = await renderQueued(source, { isStreaming: () => false, cancelled: () => false });
        if (outcome.kind === "rendered") return { svg: outcome.svg };
        throw new Error(outcome.kind === "error" ? outcome.message : "cancelled");
      },
    };
  },
  cached: (source) => (refused(source) ? undefined : cacheGet(keyOf(source), source)),
  renderQueued,
};

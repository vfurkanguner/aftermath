import mermaid from "mermaid";
import type { DiagramPlugin } from "streamdown";
import { MERMAID_IDLE_TIMEOUT_MS, MERMAID_SVG_CACHE_MAX, MERMAID_THEME_VARIABLES } from "./constants";
import { countMermaidRender } from "./diagnostics";

/*
 * The lazy mermaid chunk. Loaded only by `lazy.ts` when a message holds a ```mermaid fence.
 *
 * - Initialized once, `securityLevel: "strict"`, and the keys an init directive or front matter
 *   could use to loosen it (or restyle the app) are in `secure`, so a diagram cannot change them.
 *   No icon packs are registered and the font is the app's own, so nothing is fetched.
 * - One render at a time, each started at idle (`requestIdleCallback` with a timeout).
 * - Render ids are unique per call (`am-mermaid-<fnv1a(source)>-<counter>`), so two diagrams with
 *   one source never share a temporary node.
 * - Whatever mermaid leaves in `document.body` (a rejected render leaves `#d<id>`) is removed in
 *   `finally`.
 * - Results are kept in an LRU of MERMAID_SVG_CACHE_MAX by source hash, so a virtualized turn
 *   that remounts shows its diagram at once, without a second render.
 *
 * Streamdown's own DiagramPlugin path renders while a message is still streaming (spike S2), so
 * this plugin is not handed to Streamdown: `mermaid-block.tsx` calls `renderQueued` itself, only
 * once its turn has finished.
 */

export type MermaidOutcome =
  | { kind: "rendered"; svg: string }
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
  /** The cached SVG for this exact source, if it rendered before. */
  cached(source: string): string | undefined;
  /** Queue one render: idle-started, one at a time, cached by source. */
  renderQueued(source: string, request: RenderRequest): Promise<MermaidOutcome>;
}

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

let initialized = false;

const initialize = (): void => {
  if (initialized) return;
  initialized = true;
  const defaults = mermaid.mermaidAPI.defaultConfig.secure ?? [];
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    themeVariables: { ...MERMAID_THEME_VARIABLES },
    // §7.8 has no font token; the body's computed family is the app's UI font (F29).
    fontFamily: getComputedStyle(document.body).fontFamily,
    // A parse error rejects the render; mermaid must not draw its own error SVG into the page.
    suppressErrorRendering: true,
    secure: [...new Set([...defaults, "securityLevel", "theme", "themeVariables", "startOnLoad"])],
  });
};

/** Least-recently-used SVG cache: Map insertion order, a hit moves to the end. */
const cache = new Map<string, { source: string; svg: string }>();

const cacheGet = (key: string, source: string): string | undefined => {
  const entry = cache.get(key);
  if (entry === undefined || entry.source !== source) return undefined;
  cache.delete(key);
  cache.set(key, entry);
  return entry.svg;
};

const cachePut = (key: string, source: string, svg: string): void => {
  cache.delete(key);
  cache.set(key, { source, svg });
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
  if (hit !== undefined) return { kind: "rendered", svg: hit };
  initialize();
  renderCounter += 1;
  const id = `am-mermaid-${key}-${renderCounter}`;
  countMermaidRender(request.isStreaming());
  try {
    const { svg } = await mermaid.render(id, source);
    cachePut(key, source, svg);
    return { kind: "rendered", svg };
  } catch (cause) {
    return { kind: "error", message: errorMessage(cause) };
  } finally {
    removeStray(id);
    removeStray(`d${id}`);
    removeStray(`i${id}`);
  }
};

const renderQueued = (source: string, request: RenderRequest): Promise<MermaidOutcome> => {
  const key = fnv1a(source);
  const hit = cacheGet(key, source);
  if (hit !== undefined) return Promise.resolve({ kind: "rendered", svg: hit });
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
  cached: (source) => cacheGet(fnv1a(source), source),
  renderQueued,
};

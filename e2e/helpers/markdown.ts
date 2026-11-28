import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";

/*
 * Phase 10's markdown corpora and the scripted turns that stream them.
 *
 * Node built-ins only at run time (the Playwright import is type-only), so `e2e/demo.mjs` can
 * load this file with Node's own TypeScript stripping.
 *
 * The corpora live in `e2e/fixtures/markdown/`. The phase-10 agent fixtures in
 * `e2e/fixtures/agent/phase-10/` hold `{{corpus:<file>}}` placeholders; `buildP10Fixtures` copies
 * that dir to a scratch dir with every placeholder replaced by the corpus text, and that copy is
 * what the scripted agent reads (one source for each corpus: the seeders, the card test and the
 * streamed turns all read the same file).
 *
 * `adversarial.md` holds one marker line inside its oversized mermaid fence,
 * `%% am-e2e-oversize <n> %%`, which `loadCorpus` expands to an n-character flowchart body: the
 * 25 000-character source the plan names, generated instead of committed as 25 KB of noise.
 */

const here = dirname(fileURLToPath(import.meta.url));

export const MARKDOWN_DIR = resolve(here, "../fixtures/markdown");
export const P10_FIXTURES_SRC = resolve(here, "../fixtures/agent/phase-10");

export const CORPORA = ["rich", "math", "mermaid", "alerts", "footnotes", "tables-wide", "adversarial", "currency"] as const;
export type Corpus = (typeof CORPORA)[number];

/** The fixture word (first word of a message) that streams each corpus. */
export const CORPUS_FIXTURE: Readonly<Record<Corpus, string>> = {
  rich: "md-rich",
  math: "md-math",
  mermaid: "md-mermaid",
  alerts: "md-alerts",
  footnotes: "md-footnotes",
  "tables-wide": "md-wide",
  adversarial: "md-adversarial",
  currency: "md-currency",
};

/** The oversized mermaid source's length (plan Step 1). */
export const OVERSIZE_MERMAID_CHARS = 25_000;
const OVERSIZE_MARKER = /^%% am-e2e-oversize (\d+) %%$/m;
const CORPUS_PLACEHOLDER = /\{\{corpus:([a-z0-9-]+\.md)\}\}/g;
const NODE_ID_WIDTH = 5;

/** A flowchart body of at least `chars` characters: `  N00001 --> N00002` lines. */
export function oversizeMermaidBody(chars: number): string {
  const lines: string[] = [];
  let length = 0;
  for (let i = 1; length < chars; i++) {
    const line = `  N${String(i).padStart(NODE_ID_WIDTH, "0")} --> N${String(i + 1).padStart(NODE_ID_WIDTH, "0")}`;
    lines.push(line);
    length += line.length + 1;
  }
  return lines.join("\n");
}

/** A corpus's text, with the oversize marker expanded. */
export function loadCorpusFile(file: string): string {
  const raw = readFileSync(join(MARKDOWN_DIR, file), "utf8");
  return raw.replace(OVERSIZE_MARKER, (_m, n: string) => oversizeMermaidBody(Number(n)));
}

export const loadCorpus = (name: Corpus): string => loadCorpusFile(`${name}.md`);

/** Deep-replaces every `{{corpus:<file>}}` in a parsed fixture's strings. */
function expand(value: unknown): unknown {
  if (typeof value === "string") return value.replace(CORPUS_PLACEHOLDER, (_m, file: string) => loadCorpusFile(file));
  if (Array.isArray(value)) return value.map(expand);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
  return value;
}

/** Copies the phase-10 fixtures into `dir` with the corpora expanded; returns `dir`. */
export function buildP10Fixtures(dir: string): string {
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(P10_FIXTURES_SRC)) {
    if (!name.endsWith(".json")) continue;
    const parsed = JSON.parse(readFileSync(join(P10_FIXTURES_SRC, name), "utf8")) as unknown;
    writeFileSync(join(dir, name), `${JSON.stringify(expand(parsed))}\n`);
  }
  return dir;
}

// ---------------------------------------------------------------- DOM checks (in the page)

export type HostileScan = {
  scripts: number;
  iframes: number;
  styles: number;
  /** `name@tag` of every attribute whose name starts with `on`. */
  onAttributes: string[];
  /** `attr@tag` of every `href`/`src`/`xlink:href` starting with `javascript:` (case/space-insensitive). */
  javascriptUrls: string[];
  /**
   * Unsafe content inside mermaid `foreignObject` labels: a script, an `on*` attribute, a
   * `javascript:` URL or an external (non-`#`) href/src. Strict mermaid keeps sanitized HTML labels
   * (review I2), so their mere presence is not a finding; these are.
   */
  foreignObjectUnsafe: string[];
  /** Anchors inside a rendered mermaid SVG (a `click … href` honoured). */
  mermaidAnchors: number;
  /** `image`/`img` elements inside a mermaid SVG (an `@{ img }` shape or an `<img>` label kept). */
  mermaidImages: number;
  /** `attr@tag` of every href/xlink:href/src/srcset inside a mermaid block not pointing at a local `#id`. */
  mermaidNonLocalRefs: string[];
  /** `attr@tag` of media URLs in `scope` that would fetch from a network origin (http(s), `//`). */
  externalMedia: string[];
  /** The page-wide side-effect counter the hostile corpus tries to bump (must stay undefined). */
  hostileCounter: number | null;
  /** `#root` is still the app's root and the only element with that id (the `[^root]` footnote did not take it). */
  rootIntact: boolean;
};

/** Scans `scope` (the chat, a drawer) for anything executable that hostile text could have produced. */
export function hostileScan(scope: Locator): Promise<HostileScan> {
  return scope.evaluate((root) => {
    // The app's own server origin (its media grants, `/files?cap=…`) is the one network origin a
    // media element may use (review round 2, N3); any other origin, loopback included, is external.
    const server = (() => {
      try {
        return new URL((window as unknown as { aftermath?: { serverUrl?: string } }).aftermath?.serverUrl ?? "");
      } catch {
        return null;
      }
    })();
    const ownOrigin = (u: string): boolean => {
      try {
        const p = new URL(u, document.baseURI);
        return server !== null && (p.protocol === "http:" || p.protocol === "https:") && p.hostname === server.hostname && p.port === server.port;
      } catch {
        return false;
      }
    };
    const all = [root, ...Array.from(root.querySelectorAll("*"))];
    const onAttributes: string[] = [];
    const javascriptUrls: string[] = [];
    for (const el of all) {
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        if (name.startsWith("on")) onAttributes.push(`${name}@${el.tagName.toLowerCase()}`);
        if (["href", "src", "xlink:href", "action", "formaction"].includes(name)) {
          if (/^\s*javascript:/i.test(attr.value.replace(/[\u0000-\u001f]/g, ""))) javascriptUrls.push(`${name}@${el.tagName.toLowerCase()}`);
        }
      }
    }
    // Every URL in the value (a srcset holds several); external = a network URL not on the app's own origin.
    const isExternal = (v: string): boolean =>
      v
        .split(",")
        .map((part) => part.trim().split(/\s+/)[0] ?? "")
        .some((u) => /^(https?:|\/\/)/i.test(u) && !ownOrigin(u));
    const isJs = (v: string): boolean => /^\s*javascript:/i.test(v.replace(/[\u0000-\u001f]/g, ""));
    const foreignObjectUnsafe: string[] = [];
    for (const f of Array.from(root.querySelectorAll("foreignObject"))) {
      for (const el of Array.from(f.querySelectorAll("*"))) {
        const tag = el.tagName.toLowerCase();
        if (tag === "script") foreignObjectUnsafe.push("script");
        for (const attr of Array.from(el.attributes)) {
          const name = attr.name.toLowerCase();
          if (name.startsWith("on")) foreignObjectUnsafe.push(`${name}@${tag}`);
          if (["href", "xlink:href", "src", "srcset", "poster", "action"].includes(name) && (isJs(attr.value) || !attr.value.trim().startsWith("#"))) foreignObjectUnsafe.push(`${name}@${tag}`);
        }
      }
    }
    const mermaidNonLocalRefs: string[] = [];
    for (const el of Array.from(root.querySelectorAll('[data-testid="md-mermaid"] *'))) {
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        if (["href", "xlink:href", "src", "srcset", "poster"].includes(name) && !attr.value.trim().startsWith("#")) mermaidNonLocalRefs.push(`${name}@${el.tagName.toLowerCase()}`);
      }
    }
    const externalMedia: string[] = [];
    for (const el of Array.from(root.querySelectorAll("img, image, video, audio, source, input, picture, track, embed, object, link"))) {
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        if (["src", "href", "xlink:href", "srcset", "poster", "data"].includes(name) && isExternal(attr.value)) externalMedia.push(`${name}@${el.tagName.toLowerCase()}`);
      }
    }
    const appRoot = document.getElementById("root");
    return {
      scripts: root.querySelectorAll("script").length,
      iframes: root.querySelectorAll("iframe, frame, object, embed").length,
      styles: root.querySelectorAll("style").length,
      onAttributes,
      javascriptUrls,
      foreignObjectUnsafe,
      mermaidAnchors: root.querySelectorAll('[data-testid="md-mermaid"] svg a').length,
      mermaidImages: root.querySelectorAll('[data-testid="md-mermaid"] svg image, [data-testid="md-mermaid"] svg img').length,
      mermaidNonLocalRefs,
      externalMedia,
      hostileCounter: (window as unknown as { __amHostile?: number }).__amHostile ?? null,
      rootIntact: appRoot !== null && appRoot.contains(root) && document.querySelectorAll('[id="root"]').length === 1,
    };
  });
}

/** `data-state` of every `md-mermaid` block in `scope`, in DOM order. */
export function mermaidStates(scope: Locator): Promise<string[]> {
  return scope.locator('[data-testid="md-mermaid"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-state") ?? ""));
}

/** The computed colour of a CSS custom property, as the browser serialises `color` (rgb()). */
export function tokenColour(page: Page, token: string): Promise<string> {
  return page.evaluate((name) => {
    const probe = document.createElement("span");
    probe.style.color = `var(${name})`;
    document.body.appendChild(probe);
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return colour;
  }, token);
}

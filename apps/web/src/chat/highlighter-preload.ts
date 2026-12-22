import type { code as CodePlugin } from "@streamdown/code";
import type { CodeHighlighterPlugin } from "streamdown";
import { loadCodePlugin } from "@/markdown/lazy";

/**
 * The code plugin builds one shiki highlighter per language on its first fence, and tokenising
 * the first lines compiles the grammar's regexes: together one 50-90 ms main-thread task in
 * the middle of the first streamed reply. Building them in idle
 * time after start-up moves that cost out of the stream. One language per idle callback
 * (`requestIdleCallback`, so a step starts only when the renderer has no frame or input work
 * pending), each with a timeout so the preload still ends on a renderer that is never idle;
 * no step is longer than a single highlighter's build and first tokenising.
 */
/** A snippet per language that touches its common grammar rules (strings, comments, calls, types, ...). */
const TS_SAMPLE = [
  'import { a } from "x";',
  "// note",
  "export interface T<U> { id: number; tags?: string[] }",
  "export async function f(x: T, n = 1): Promise<void> {",
  "  const s = `v ${n}`;",
  "  if (x.id > 0 && /re+/.test(s)) { await g(x); }",
  "  return;",
  "}",
  "class C extends B { private v = 1; }",
  "",
].join("\n");
type PreloadLanguage = Parameters<typeof CodePlugin.highlight>[0]["language"];
const PRELOAD_SAMPLES: readonly (readonly [PreloadLanguage, string])[] = [
  ["ts", TS_SAMPLE],
  ["tsx", `${TS_SAMPLE}const e = <div className="a">{x}</div>;\n`],
  ["js", TS_SAMPLE.replace(/: \w+(<\w+>)?(\[\])?/g, "")],
  ["json", '{"a": [1, 2.5, true, null], "b": {"c": "d"}}\n'],
  ["bash", '#!/bin/bash\nset -e\nfor f in *.txt; do echo "$f" | grep -v x > out; done\nif [ -n "$A" ]; then export A=1; fi\n'],
  ["python", 'import os\n@dec\ndef f(x: int = 1) -> str:\n    """doc"""\n    return f"{x}" if x else None\nclass C(B):\n    pass\n'],
  ["css", ".a > b:hover { color: #fff; margin: 0 auto; }\n@media (min-width: 10px) { :root { --x: 1px; } }\n"],
  ["html", '<!doctype html>\n<div class="a" id=\'b\'><span>x</span><!-- c --></div>\n'],
  ["rust", 'use std::io;\nfn main() -> Result<(), E> {\n    let v: Vec<u8> = vec![1, 2];\n    match x { Some(a) => println!("{a}"), None => {} }\n}\nstruct S<\'a> { r: &\'a str }\n'],
  ["go", 'package main\nimport "fmt"\nfunc main() {\n\tx := []int{1}\n\tfor _, v := range x { fmt.Println(v) }\n}\ntype T struct { A string }\n'],
  ["markdown", "# H\n\n- a **b** _c_ `d` [e](f)\n\n> q\n"],
  ["yaml", 'a: 1\nb:\n  - c: "d"\n  - e: true # note\n'],
  ["diff", "--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y\n"],
  ["sql", "SELECT a, count(*) FROM t WHERE b > 1 AND c LIKE 'x' GROUP BY a ORDER BY 2 DESC;\n"],
];
/** After start-up has settled. */
const PRELOAD_START_DELAY_MS = 2_000;
/** Between two languages, so input and frames in between are not starved. */
const PRELOAD_GAP_MS = 250;
/** A step that found no idle time runs after this long anyway (`requestIdleCallback`'s timeout). */
const PRELOAD_IDLE_TIMEOUT_MS = 1_000;

/** Runs `step` in idle time, or after `PRELOAD_IDLE_TIMEOUT_MS`; a plain timer where idle callbacks are missing. */
const whenIdle = (step: () => void): void => {
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(() => step(), { timeout: PRELOAD_IDLE_TIMEOUT_MS });
  } else {
    setTimeout(step, 0);
  }
};

let started = false;
let ready = 0;

/** Test-only count of preloaded languages (0/0 while preload has not been scheduled on a chat-free screen). */
export const highlighterDiagnostics = (): { languages: number; ready: number } => ({
  languages: started ? PRELOAD_SAMPLES.length : 0,
  ready,
});

const preloadOne = (plugin: CodeHighlighterPlugin, index: number): void => {
  const entry = PRELOAD_SAMPLES[index];
  if (entry === undefined) return;
  const [language, sample] = entry;
  const next = () => {
    ready += 1;
    setTimeout(() => whenIdle(() => preloadOne(plugin, index + 1)), PRELOAD_GAP_MS);
  };
  // Building the highlighter is not enough: the grammar's regexes compile on their first match,
  // so a sample is tokenised too. `null` means it is loading and will call back.
  const done = plugin.highlight({ code: sample, language, themes: plugin.getThemes() }, next);
  if (done !== null) next();
};

export const schedulePreloadHighlighter = (): void => {
  if (started) return;
  started = true;
  setTimeout(
    () =>
      whenIdle(() => {
        void loadCodePlugin()
          .then((plugin) => preloadOne(plugin, 0))
          .catch(() => {
            started = false;
          });
      }),
    PRELOAD_START_DELAY_MS,
  );
};

import type { Extension } from "@codemirror/state";

/*
 * The Editor's syntax highlighting: a CodeMirror language per file extension, loaded on first use
 * (each grammar is its own chunk, so the panel's start costs none of them). Anything else opens as
 * plain text.
 */

type Loader = () => Promise<Extension>;

const js = (opts: { jsx?: boolean; typescript?: boolean }): Loader => () =>
  import("@codemirror/lang-javascript").then((m) => m.javascript(opts));

const BY_EXT: Readonly<Record<string, Loader>> = {
  js: js({}),
  mjs: js({}),
  cjs: js({}),
  jsx: js({ jsx: true }),
  ts: js({ typescript: true }),
  mts: js({ typescript: true }),
  cts: js({ typescript: true }),
  tsx: js({ jsx: true, typescript: true }),
  json: () => import("@codemirror/lang-json").then((m) => m.json()),
  jsonc: () => import("@codemirror/lang-json").then((m) => m.json()),
  css: () => import("@codemirror/lang-css").then((m) => m.css()),
  scss: () => import("@codemirror/lang-css").then((m) => m.css()),
  html: () => import("@codemirror/lang-html").then((m) => m.html()),
  htm: () => import("@codemirror/lang-html").then((m) => m.html()),
  vue: () => import("@codemirror/lang-html").then((m) => m.html()),
  svelte: () => import("@codemirror/lang-html").then((m) => m.html()),
  md: () => import("@codemirror/lang-markdown").then((m) => m.markdown()),
  mdx: () => import("@codemirror/lang-markdown").then((m) => m.markdown()),
  py: () => import("@codemirror/lang-python").then((m) => m.python()),
  rs: () => import("@codemirror/lang-rust").then((m) => m.rust()),
  go: () => import("@codemirror/lang-go").then((m) => m.go()),
  java: () => import("@codemirror/lang-java").then((m) => m.java()),
  kt: () => import("@codemirror/lang-java").then((m) => m.java()),
  c: () => import("@codemirror/lang-cpp").then((m) => m.cpp()),
  h: () => import("@codemirror/lang-cpp").then((m) => m.cpp()),
  cc: () => import("@codemirror/lang-cpp").then((m) => m.cpp()),
  cpp: () => import("@codemirror/lang-cpp").then((m) => m.cpp()),
  hpp: () => import("@codemirror/lang-cpp").then((m) => m.cpp()),
  m: () => import("@codemirror/lang-cpp").then((m) => m.cpp()),
  mm: () => import("@codemirror/lang-cpp").then((m) => m.cpp()),
  sql: () => import("@codemirror/lang-sql").then((m) => m.sql()),
  yml: () => import("@codemirror/lang-yaml").then((m) => m.yaml()),
  yaml: () => import("@codemirror/lang-yaml").then((m) => m.yaml()),
};

/** The extension `languageOf` keys on: the last dot's suffix, lower-cased; none for a dotfile. */
export const extOf = (path: string): string => {
  const name = path.split("/").at(-1) ?? path;
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};

const NAMES: Readonly<Record<string, string>> = {
  js: "JavaScript", mjs: "JavaScript", cjs: "JavaScript", jsx: "JavaScript React",
  ts: "TypeScript", mts: "TypeScript", cts: "TypeScript", tsx: "TypeScript React",
  json: "JSON", jsonc: "JSON", css: "CSS", scss: "SCSS", html: "HTML", htm: "HTML", vue: "Vue", svelte: "Svelte",
  md: "Markdown", mdx: "MDX", py: "Python", rs: "Rust", go: "Go", java: "Java", kt: "Kotlin", swift: "Swift", rb: "Ruby",
  c: "C", h: "C", cc: "C++", cpp: "C++", hpp: "C++", m: "Objective-C", mm: "Objective-C++",
  sql: "SQL", yml: "YAML", yaml: "YAML", toml: "TOML", sh: "Shell", zsh: "Shell", bash: "Shell",
};

/** The file's language as the Editor's status line names it. */
export const languageNameOf = (path: string): string => NAMES[extOf(path)] ?? "Plain text";

/** The file's language, or null for plain text. */
export const languageLoaderOf = (path: string): Loader | null => BY_EXT[extOf(path)] ?? null;

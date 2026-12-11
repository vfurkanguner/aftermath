import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileToolReadDenied } from "@aftermath/agent-claude";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { physicalPath } from "../fs/physical-path.js";

/**
 * C0 §2 "Reads", the file tools: on a sandboxed thread, Read/Grep/Glob into a `denyRead` path
 * (not re-allowed) are refused, as is a search whose root holds one. Real dirs under one temp root.
 */

let R = "";
const p = (rel: string): string => join(R, rel);
let policy = { denyRead: [] as string[], allowRead: [] as string[] };

beforeAll(() => {
  R = physicalPath(mkdtempSync(join(tmpdir(), "read-deny-")));
  for (const dir of ["home/.ssh", "data/attachments/thread-a", "data/attachments/thread-b", "data/accounts/a/config/projects", "repo/src"]) mkdirSync(p(dir), { recursive: true });
  writeFileSync(p("home/.ssh/id_rsa"), "x");
  symlinkSync(p("home/.ssh"), p("repo/ssh-link"));
  policy = {
    denyRead: [p("home/.ssh"), p("data")],
    // A turn of thread A: only its own attachment folder.
    allowRead: [p("data/attachments/thread-a"), p("data/accounts/a/config/projects")],
  };
});

afterAll(() => {
  if (R !== "") rmSync(R, { recursive: true, force: true });
});

const denied = (tool: string, input: unknown) => fileToolReadDenied(tool, input, p("repo"), policy);

test("Read of a denied file, or a case variant of it, is refused", () => {
  expect(denied("Read", { file_path: p("home/.ssh/id_rsa") })).toBe(true);
  expect(denied("Read", { file_path: p("home/.SSH/id_rsa") })).toBe(true);
  expect(denied("Read", { file_path: p("data/state.db") })).toBe(true);
});

test("Read through a symlink, or a relative path, into a denied dir is refused", () => {
  expect(denied("Read", { file_path: p("repo/ssh-link/id_rsa") })).toBe(true);
  expect(denied("Read", { file_path: "../home/.ssh/id_rsa" })).toBe(true);
});

test("allowRead re-opens its paths inside a denied dir", () => {
  expect(denied("Read", { file_path: p("data/attachments/thread-a/clip.mp4") })).toBe(false);
  expect(denied("Grep", { pattern: "x", path: p("data/accounts/a/config/projects") })).toBe(false);
});

test("another thread's attachment folder, a pending upload and the attachments dir itself are refused", () => {
  // Thread B may be another project's chat: an `.env` attached there is not thread A's to read.
  expect(denied("Read", { file_path: p("data/attachments/thread-b/secret.env") })).toBe(true);
  expect(denied("Read", { file_path: p("data/attachments/thread-a/../thread-b/secret.env") })).toBe(true);
  expect(denied("Read", { file_path: p("data/attachments/pending.json") })).toBe(true);
  expect(denied("Glob", { pattern: "**/*", path: p("data/attachments") })).toBe(true);
  expect(denied("Grep", { pattern: "KEY", path: p("data/attachments") })).toBe(true);
  expect(denied("Glob", { pattern: "*", path: p("data/attachments/thread-a") })).toBe(false);
});

test("project files stay readable and searchable", () => {
  expect(denied("Read", { file_path: p("repo/src/a.ts") })).toBe(false);
  expect(denied("Grep", { pattern: "x" })).toBe(false);
  expect(denied("Glob", { pattern: "**/*.ts", path: p("repo/src") })).toBe(false);
});

test("Grep or Glob into, or rooted above, a denied path is refused", () => {
  expect(denied("Grep", { pattern: "BEGIN", path: p("home/.ssh") })).toBe(true);
  expect(denied("Glob", { pattern: "*", path: p("home/.ssh") })).toBe(true);
  expect(denied("Grep", { pattern: "BEGIN", path: p("home") })).toBe(true);
  expect(denied("Glob", { pattern: "**/*", path: R })).toBe(true);
});

test("second review item 1: a ~ path is the home dir, not a folder named ~ in the cwd", () => {
  const saved = process.env.HOME;
  process.env.HOME = p("home");
  try {
    expect(denied("Read", { file_path: "~/.ssh/id_rsa" })).toBe(true);
    expect(denied("Grep", { pattern: "BEGIN", path: "~/.ssh" })).toBe(true);
    // A search of the whole home walks into ~/.ssh.
    expect(denied("Grep", { pattern: "BEGIN", path: "~" })).toBe(true);
    expect(denied("Glob", { pattern: "*", path: "~" })).toBe(true);
    // `~user` cannot be resolved here: refused.
    expect(denied("Read", { file_path: "~root/.ssh/id_rsa" })).toBe(true);
    // A home file outside every denied path stays readable.
    expect(denied("Read", { file_path: "~/notes.txt" })).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
  }
});

test("second review item 2: Glob checks an absolute or escaping pattern, not only path", () => {
  expect(denied("Glob", { pattern: `${p("home/.ssh")}/*` })).toBe(true);
  expect(denied("Glob", { pattern: p("home/.ssh/id_rsa") })).toBe(true);
  expect(denied("Glob", { pattern: `${p("data")}/**/*.db`, path: p("repo/src") })).toBe(true);
  expect(denied("Glob", { pattern: "../home/.ssh/*" })).toBe(true);
  // Rooted above a denied path: the whole temp root, or the file system root.
  expect(denied("Glob", { pattern: `${R}/**/id_rsa` })).toBe(true);
  expect(denied("Glob", { pattern: "/**/id_rsa" })).toBe(true);
  // A pattern that stays in the project, or reaches a re-allowed dir, is fine.
  expect(denied("Glob", { pattern: "src/**/*.ts" })).toBe(false);
  expect(denied("Glob", { pattern: `${p("data/attachments/thread-a")}/*.mp4` })).toBe(false);
  // The attachments dir itself (pending uploads, every thread) is not re-allowed.
  expect(denied("Glob", { pattern: `${p("data/attachments")}/*/*.env` })).toBe(true);
  // A Glob whose pattern is not a string is refused.
  expect(denied("Glob", { pattern: 7 })).toBe(true);
});

test("third review: a Glob brace group with / or ~, or a .. after a glob segment, is refused", () => {
  // A brace (or other group) that expands to an absolute or home path: the prefix is empty.
  expect(denied("Glob", { pattern: `{${p("home/.ssh")},x}/*` })).toBe(true);
  expect(denied("Glob", { pattern: "{~/.ssh,x}/*" })).toBe(true);
  expect(denied("Glob", { pattern: "{~,x}/.ssh/*" })).toBe(true);
  expect(denied("Glob", { pattern: `@(${p("home/.ssh")}|x)/*` })).toBe(true);
  // `..` after the prefix stopped climbs out of it.
  const ups = p("repo").split("/").filter(Boolean).map(() => "..").join("/");
  expect(denied("Glob", { pattern: `x*/${ups}/${p("home/.ssh").slice(1)}/*` })).toBe(true);
  expect(denied("Glob", { pattern: "*/../../home/.ssh/*" })).toBe(true);
  expect(denied("Glob", { pattern: "{..,x}/{..,x}/home/.ssh/*" })).toBe(true);
  expect(denied("Glob", { pattern: "{.,x}./{.,x}./home/.ssh/*" })).toBe(true);
  expect(denied("Glob", { pattern: "{a,{b,..}}/{..,x}/home/.ssh/*" })).toBe(true);
  expect(denied("Glob", { pattern: "@(..|x)/@(..|x)/home/.ssh/*" })).toBe(true);
  // Review of the fix: an escaped `.`, `/` or `~` is the plain character to the glob engine.
  expect(denied("Glob", { pattern: "*/\\.\\./\\.\\./home/.ssh/*" })).toBe(true);
  expect(denied("Glob", { pattern: "x*/.\\./.\\./home/.ssh/*" })).toBe(true);
  expect(denied("Glob", { pattern: `{${p("home/.ssh").replaceAll("/", "\\/")},x}/*` })).toBe(true);
  expect(denied("Glob", { pattern: "{\\~/.ssh,x}/*" })).toBe(true);
  // Pre-merge review: a stray `]` or `)` inside a brace closes only its own kind, so the brace
  // stays open and the `/` after it is still seen.
  expect(denied("Glob", { pattern: `{],${p("home/.ssh")}}/*` })).toBe(true);
  expect(denied("Glob", { pattern: `{),${p("home/.ssh")}}/*` })).toBe(true);
  expect(denied("Glob", { pattern: `{a],${p("home/.ssh")}}/*` })).toBe(true);
  expect(denied("Glob", { pattern: "{),~/.ssh}/*" })).toBe(true);
  // ...and in the `..` check: a stray `)` (or an unclosed group) cannot end a brace early.
  expect(denied("Glob", { pattern: "{),..}/{),..}/home/.ssh/*" })).toBe(true);
  expect(denied("Glob", { pattern: "@(),..)/@(),..)/home/.ssh/*" })).toBe(true);
  expect(denied("Glob", { pattern: "{(,..}/{(,..}/home/.ssh/*" })).toBe(true);
  expect(denied("Glob", { pattern: "{],..}/{],..}/home/.ssh/*" })).toBe(true);
  // A closer inside a character class is literal to the engine (ripgrep reads `{[}],x}` as the
  // alternatives `[}]` and `x`), so it does not end the brace or extglob around it.
  expect(denied("Glob", { pattern: `{[}],${p("home/.ssh")}}/*` })).toBe(true);
  expect(denied("Glob", { pattern: "{[}],~/.ssh}/*" })).toBe(true);
  expect(denied("Glob", { pattern: `@([)]|${p("home/.ssh")})/*` })).toBe(true);
  expect(denied("Glob", { pattern: `{[!}],${p("home/.ssh")}}/*` })).toBe(true);
  expect(denied("Glob", { pattern: "{[}],..}/{[}],..}/home/.ssh/*" })).toBe(true);
  expect(denied("Glob", { pattern: "{..,[{][}]}/{..,[{][}]}/home/.ssh/*" })).toBe(true);
  // A class holding a brace character, inside a brace that stays in the project, is fine.
  expect(denied("Glob", { pattern: "src/{[}]x,y}/*.ts" })).toBe(false);
  // Balanced mixed nesting still expands and stays allowed when it never makes `..`.
  expect(denied("Glob", { pattern: "src/{a,@(b|c)}/*.ts" })).toBe(false);
  // Character classes are matchers, like `?` and `*`: they match listed names, and no engine lists
  // `..`, so they never climb (only literal text from braces/extglobs does).
  expect(denied("Glob", { pattern: "x*/[.][.]/y" })).toBe(false);
  expect(denied("Glob", { pattern: "src/[.]../x" })).toBe(false);
  // Ordinary brace, class and wildcard patterns, and an escaped brace, stay allowed.
  expect(denied("Glob", { pattern: "**/*.{ts,tsx}" })).toBe(false);
  expect(denied("Glob", { pattern: "src/{a,b}/[a-z]*.ts" })).toBe(false);
  expect(denied("Glob", { pattern: "src/\\{x/*.ts" })).toBe(false);
  // A name holding `..` but not being `..`: Next.js catch-all and route-group dirs.
  expect(denied("Glob", { pattern: "app/[...slug]/*.tsx" })).toBe(false);
  expect(denied("Glob", { pattern: "**/[...slug]/**" })).toBe(false);
  expect(denied("Glob", { pattern: "app/(marketing)/**/*.tsx" })).toBe(false);
  expect(denied("Glob", { pattern: "**/*..bak" })).toBe(false);
  // A leading `..` before any glob segment is still resolved and checked as before.
  expect(denied("Glob", { pattern: "../repo/src/*.ts" })).toBe(false);
});

test("fail closed on a Read with no usable path; other tools and an empty policy are untouched", () => {
  expect(denied("Read", {})).toBe(true);
  expect(denied("Read", { file_path: 42 })).toBe(true);
  expect(denied("Bash", { command: `cat ${p("home/.ssh/id_rsa")}` })).toBe(false);
  expect(fileToolReadDenied("Read", { file_path: p("home/.ssh/id_rsa") }, p("repo"), { denyRead: [], allowRead: [] })).toBe(false);
});

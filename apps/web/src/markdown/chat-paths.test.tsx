import { chatPathCandidate, type ChatPathInfo } from "@aftermath/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vite-plus/test";

/*
 * Chat paths and unlabeled fences: which inline code is looked up as a path, what a found path
 * offers (an app or script: Show in Finder only), and ▶ on an unlabeled fence only when every
 * command in it is known to the shell.
 */

vi.mock("@/dock/panel-openers", () => ({ runInTerminal: () => undefined }));
vi.mock("@/frames/html-render", () => ({ HtmlRenderToggle: () => null }));

const answers = new Map<string, ChatPathInfo>();
const knownCommands = new Set<string>();
vi.mock("./local-lookups", async () => {
  const { createContext } = await import("react");
  return {
    PathScopeContext: createContext(null),
    useChatPath: (scope: unknown, path: string | null) => (scope === null || path === null ? undefined : answers.get(path)),
    useCommandsKnown: (names: readonly string[] | null) => (names === null ? undefined : names.every((n) => knownCommands.has(n))),
    openChatPath: async () => ({ ok: true, value: undefined }),
  };
});

const { PathScopeContext } = await import("./local-lookups");
const { CodeRunThreadContext, MarkdownCode } = await import("./mermaid-block");

describe("chatPathCandidate", () => {
  test("absolute, home and relative paths are candidates", () => {
    for (const p of [
      "~/Desktop/Aftermath-df9d4a30.zip",
      "~",
      "/Applications/Aftermath.app",
      "/tmp/My Folder/x.txt",
      "apps/web/src/markdown",
      "./src",
      "../sibling/x",
      "package.json",
      "src/",
    ]) {
      expect(chatPathCandidate(p), p).not.toBeNull();
    }
  });

  test("commands, URLs, globs, hosts, versions, path:line and bare words are not", () => {
    for (const p of [
      "npm run build",
      "cd apps/web",
      "xattr -dr com.apple.quarantine",
      "https://example.com/a",
      "//host/share",
      "src/*.ts",
      "$HOME/x",
      "~user/x",
      "example.com",
      "1.2.3",
      "src/x.ts:12",
      "useState",
      "README",
      "a\nb",
      "",
    ]) {
      expect(chatPathCandidate(p), p).toBeNull();
    }
  });
});

const inChat = (node: React.ReactNode) =>
  renderToStaticMarkup(
    <CodeRunThreadContext.Provider value="th1">
      <PathScopeContext.Provider value={{ projectId: null, threadId: "th1" }}>{node}</PathScopeContext.Provider>
    </CodeRunThreadContext.Provider>,
  );

/** The card drawer: no chat (no ▶), paths read from the card's thread if it has one, else the project. */
const inDrawer = (node: React.ReactNode, cardThreadId: string | null) =>
  renderToStaticMarkup(<PathScopeContext.Provider value={{ projectId: "p1", threadId: cardThreadId }}>{node}</PathScopeContext.Provider>);

describe("inline code naming a path", () => {
  test("an existing file: Open, Show in Finder and (in the checkout) Open in Editor", () => {
    answers.set("src/app.ts", { path: "src/app.ts", kind: "file", openable: true, editorPath: "src/app.ts" });
    const html = inChat(<MarkdownCode>src/app.ts</MarkdownCode>);
    expect(html).toContain('data-testid="chat-path"');
    expect(html).toContain('data-testid="chat-path-open"');
    expect(html).toContain('data-testid="chat-path-reveal"');
    expect(html).toContain('data-testid="chat-path-editor"');
  });

  test("an app or script: Show in Finder only", () => {
    answers.set("/Applications/Aftermath.app", { path: "/Applications/Aftermath.app", kind: "dir", openable: false, editorPath: null });
    const html = inChat(<MarkdownCode>/Applications/Aftermath.app</MarkdownCode>);
    expect(html).toContain('data-testid="chat-path-reveal"');
    expect(html).not.toContain('data-testid="chat-path-open"');
    expect(html).not.toContain('data-testid="chat-path-editor"');
  });

  test("a path that does not exist, or one not answered yet, is plain code", () => {
    answers.set("~/gone.zip", { path: "~/gone.zip", kind: null, openable: false, editorPath: null });
    expect(inChat(<MarkdownCode>~/gone.zip</MarkdownCode>)).not.toContain("<button");
    expect(inChat(<MarkdownCode>~/never-asked.zip</MarkdownCode>)).not.toContain("<button");
  });

  test("in the card drawer the Editor opens on the card's thread (none without one); without a scope, no lookup", () => {
    answers.set("src/app.ts", { path: "src/app.ts", kind: "file", openable: true, editorPath: "src/app.ts" });
    const withThread = inDrawer(<MarkdownCode>src/app.ts</MarkdownCode>, "card-thread");
    expect(withThread).toContain('data-testid="chat-path-open"');
    expect(withThread).toContain('data-testid="chat-path-editor"');
    const noThread = inDrawer(<MarkdownCode>src/app.ts</MarkdownCode>, null);
    expect(noThread).toContain('data-testid="chat-path-open"');
    expect(noThread).not.toContain('data-testid="chat-path-editor"');
    expect(renderToStaticMarkup(<MarkdownCode>src/app.ts</MarkdownCode>)).not.toContain("<button");
  });
});

const fence = (code: string, language?: string) => (
  <MarkdownCode data-block="" className={language === undefined ? undefined : `language-${language}`}>
    {code}
  </MarkdownCode>
);

describe("▶ on fences", () => {
  test("an unlabeled fence whose commands are all known gets ▶", () => {
    knownCommands.add("xattr");
    expect(inChat(fence("xattr -dr com.apple.quarantine /Applications/Aftermath.app"))).toContain('data-testid="code-run-button"');
    expect(inChat(fence("cd /tmp && pwd"))).toContain('data-testid="code-run-button"');
  });

  test("an unlabeled fence with an unknown command, prose or a waiting shell gets none", () => {
    expect(inChat(fence("frobnicate --all"))).not.toContain("code-run-button");
    expect(inChat(fence("Hello there, this is prose."))).not.toContain("code-run-button");
    expect(inChat(fence('echo "open'))).not.toContain("code-run-button");
    expect(inChat(fence("# only a comment"))).not.toContain("code-run-button");
  });

  test("a labeled non-shell fence never gets ▶; a shell one always did", () => {
    knownCommands.add("print");
    expect(inChat(fence('print("x")', "python"))).not.toContain("code-run-button");
    expect(inChat(fence("frobnicate --all", "bash"))).toContain('data-testid="code-run-button"');
  });
});

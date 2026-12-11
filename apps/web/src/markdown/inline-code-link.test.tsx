import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vite-plus/test";

// The panel openers reach the app shell (window globals); nothing here opens a panel.
vi.mock("@/dock/panel-openers", () => ({ runInTerminal: () => undefined }));
vi.mock("@/frames/html-render", () => ({ HtmlRenderToggle: () => null }));

const { InsideLinkContext } = await import("./footnotes");
const { CodeRunThreadContext, MarkdownCode } = await import("./mermaid-block");

/* A `path:line` in inline code opens the Editor, except inside a link (no button inside an `<a>`). */

const render = (inLink: boolean) =>
  renderToStaticMarkup(
    <CodeRunThreadContext.Provider value="th1">
      <InsideLinkContext.Provider value={inLink}>
        <MarkdownCode>src/x.ts:12</MarkdownCode>
      </InsideLinkContext.Provider>
    </CodeRunThreadContext.Provider>,
  );

test("inline path:line is an Editor button, but plain code inside a link", () => {
  expect(render(false)).toContain('data-testid="code-path-link"');
  const inLink = render(true);
  expect(inLink).not.toContain("<button");
  expect(inLink).toContain("src/x.ts:12");
});

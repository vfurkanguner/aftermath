import { describe, expect, it } from "vite-plus/test";
import { buildDocTree, docMetaParts, docPaths, readMinutes, searchPages, splitTitle, titleFromName, trailTo } from "./docs-tree";

const PATHS = [
  "README.md",
  "package.json",
  "src/README.md",
  "docs/release-process.md",
  "docs/architecture/README.md",
  "docs/architecture/server.md",
  "docs/architecture/board-server.md",
  "docs/architecture/notes.txt",
  "docs/runbooks/deploy.md",
  "docs/design/ui-v2/theme.css",
];

describe("docPaths", () => {
  it("keeps the root README and Markdown under docs/ only", () => {
    expect(docPaths(PATHS)).toEqual([
      "README.md",
      "docs/release-process.md",
      "docs/architecture/README.md",
      "docs/architecture/server.md",
      "docs/architecture/board-server.md",
      "docs/runbooks/deploy.md",
    ]);
  });
});

describe("buildDocTree", () => {
  const tree = buildDocTree(PATHS);

  it("puts Overview first, then pages and folders by title", () => {
    expect(tree.map((n) => n.title)).toEqual(["Overview", "Architecture", "Release process", "Runbooks"]);
    expect(tree[0]!.path).toBe("README.md");
  });

  it("makes a folder with a README its own page, its other pages nested", () => {
    const arch = tree[1]!;
    expect(arch.path).toBe("docs/architecture/README.md");
    expect(arch.children.map((c) => c.title)).toEqual(["Board server", "Server"]);
  });

  it("leaves a folder without an index as a folder", () => {
    expect(tree[3]!.path).toBeNull();
    expect(tree[3]!.children.map((c) => c.path)).toEqual(["docs/runbooks/deploy.md"]);
  });

  it("drops folders with no Markdown in them", () => {
    expect(tree.some((n) => n.title === "Design")).toBe(false);
  });

  it("uses docs/README.md as Overview when the root has none", () => {
    expect(buildDocTree(["docs/README.md", "docs/a.md"]).map((n) => [n.title, n.path])).toEqual([
      ["Overview", "docs/README.md"],
      ["A", "docs/a.md"],
    ]);
  });

  it("is empty for a project with no docs", () => {
    expect(buildDocTree(["src/index.ts"])).toEqual([]);
  });
});

describe("trailTo and searchPages", () => {
  const tree = buildDocTree(PATHS);
  it("reads the breadcrumb down to a page", () => {
    expect(trailTo(tree, "docs/architecture/board-server.md")).toEqual(["Architecture", "Board server"]);
    expect(trailTo(tree, "missing.md")).toEqual([]);
  });
  it("finds pages by every word of the query, in title or path", () => {
    expect(searchPages(tree, "board").map((n) => n.path)).toEqual(["docs/architecture/board-server.md"]);
    expect(searchPages(tree, "architecture server").map((n) => n.path)).toEqual([
      "docs/architecture/board-server.md",
      "docs/architecture/server.md",
    ]);
    expect(searchPages(tree, "  ")).toEqual([]);
  });
});

describe("titles and reading time", () => {
  it("humanises a file name", () => {
    expect(titleFromName("release-process.md")).toBe("Release process");
    expect(titleFromName("board_server.MD")).toBe("Board server");
  });
  it("takes the first H1 as the title and drops it from the body", () => {
    expect(splitTitle("\n# Board server\n\nThe board.\n", "x")).toEqual({ title: "Board server", body: "The board.\n" });
    expect(splitTitle("No heading", "Fallback")).toEqual({ title: "Fallback", body: "No heading" });
    expect(splitTitle("## Section\n# Late", "F").title).toBe("F");
  });
  it("counts at least a minute", () => {
    expect(readMinutes("")).toBe(1);
    expect(readMinutes(Array.from({ length: 660 }, () => "word").join(" "))).toBe(3);
  });
});

describe("docMetaParts", () => {
  const ago = () => "2 h ago";
  it("names the last commit's author and counts the linked cards", () => {
    expect(docMetaParts({ editedBy: { name: "Claude", at: 0, uncommitted: false }, linkedCards: [1, 2, 3] }, ago)).toEqual([
      "Edited by Claude · 2 h ago",
      "Linked to 3 cards",
    ]);
  });
  it("says a page with changes not committed was edited here, and leaves out what is unknown", () => {
    expect(docMetaParts({ editedBy: { name: null, at: 0, uncommitted: true }, linkedCards: [1] }, ago)).toEqual(["Edited here · 2 h ago", "Linked to 1 card"]);
    expect(docMetaParts({ editedBy: null, linkedCards: [] }, ago)).toEqual([]);
  });
});

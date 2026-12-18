/*
 * Docs (UI v2): a project's pages are its Markdown files, read
 * from its checkout: the root README.md ("Overview") and every `.md` under `docs/`. A folder is a
 * page of its own when it holds a README.md or index.md; its other pages nest under it. Pure: the
 * panel feeds it the paths the editor's file list returns.
 */

/** One page in the tree; `path` null for a folder with no page of its own. */
export interface DocNode {
  /** Stable key: the folder's path for a folder, else the file's. */
  readonly key: string;
  readonly title: string;
  readonly path: string | null;
  readonly children: ReadonlyArray<DocNode>;
}

const DOCS_DIR = "docs/";
const isMarkdown = (path: string): boolean => /\.md$/i.test(path);
const isIndex = (name: string): boolean => /^(readme|index)\.md$/i.test(name);

/** The pages Docs shows, out of every file of a checkout. */
export const docPaths = (paths: ReadonlyArray<string>): ReadonlyArray<string> =>
  paths.filter((p) => (isMarkdown(p) && p.startsWith(DOCS_DIR)) || /^readme\.md$/i.test(p));

/** "release-process.md" → "Release process"; a folder's name the same way. */
export const titleFromName = (name: string): string => {
  const words = name.replace(/\.md$/i, "").replace(/[-_]+/g, " ").trim();
  return words === "" ? name : words.charAt(0).toUpperCase() + words.slice(1);
};

interface Dir {
  readonly files: Map<string, string>;
  readonly dirs: Map<string, Dir>;
}
const newDir = (): Dir => ({ files: new Map(), dirs: new Map() });

const byTitle = (a: DocNode, b: DocNode): number => a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: "base" });

const nodesOf = (dir: Dir, base: string): DocNode[] => {
  const nodes: DocNode[] = [];
  for (const [name, path] of dir.files) {
    if (!isIndex(name)) nodes.push({ key: path, title: titleFromName(name), path, children: [] });
  }
  for (const [name, sub] of dir.dirs) {
    const key = `${base}${name}`;
    const index = [...sub.files].find(([n]) => isIndex(n))?.[1] ?? null;
    const children = nodesOf(sub, `${key}/`);
    if (index === null && children.length === 0) continue;
    nodes.push({ key, title: titleFromName(name), path: index, children });
  }
  return nodes.sort(byTitle);
};

/** The page tree of one project: Overview (the root README) first, then `docs/`'s pages by title. */
export const buildDocTree = (paths: ReadonlyArray<string>): ReadonlyArray<DocNode> => {
  const root = newDir();
  let overview: string | null = null;
  for (const path of docPaths(paths)) {
    if (!path.startsWith(DOCS_DIR)) {
      overview = path;
      continue;
    }
    const parts = path.slice(DOCS_DIR.length).split("/");
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      let next = dir.dirs.get(part);
      if (next === undefined) {
        next = newDir();
        dir.dirs.set(part, next);
      }
      dir = next;
    }
    dir.files.set(parts[parts.length - 1]!, path);
  }
  const docsIndex = [...root.files].find(([n]) => isIndex(n))?.[1] ?? null;
  const first = overview ?? docsIndex;
  const head: DocNode[] = first === null ? [] : [{ key: first, title: "Overview", path: first, children: [] }];
  return [...head, ...nodesOf(root, DOCS_DIR)];
};

/** The titles from the tree's root down to the page at `path` (the breadcrumb); empty when absent. */
export const trailTo = (tree: ReadonlyArray<DocNode>, path: string): ReadonlyArray<string> => {
  for (const node of tree) {
    if (node.path === path) return [node.title];
    const below = trailTo(node.children, path);
    if (below.length > 0) return [node.title, ...below];
  }
  return [];
};

/** Every page of the tree, depth first (search runs over these). */
export const flatPages = (tree: ReadonlyArray<DocNode>): ReadonlyArray<DocNode> =>
  tree.flatMap((n) => [...(n.path === null ? [] : [n]), ...flatPages(n.children)]);

/** The pages whose title or path holds every word of `query` (case-insensitive). */
export const searchPages = (tree: ReadonlyArray<DocNode>, query: string): ReadonlyArray<DocNode> => {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w !== "");
  if (words.length === 0) return [];
  return flatPages(tree).filter((n) => {
    const hay = `${n.title} ${n.path ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
};

/** A page's own title (its first `# ` heading) and the body under it; the file's name when it has none. */
export const splitTitle = (content: string, fallback: string): { readonly title: string; readonly body: string } => {
  const m = /^(?:\s*\n)*# +(.+?)\s*#*\s*(?:\n|$)/.exec(content);
  if (m === null) return { title: fallback, body: content };
  return { title: m[1]!, body: content.slice(m[0].length).replace(/^\s*\n/, "") };
};

/** Minutes to read `text` at 220 words a minute, at least 1. */
export const readMinutes = (text: string): number => {
  const words = text.split(/\s+/).filter((w) => w !== "").length;
  return Math.max(1, Math.round(words / 220));
};

/**
 * P8c: the words after a page's read time, from `EditorDocInfo`: "Edited by Claude · 2 h ago",
 * "Edited here · 5 min ago" (changes not committed yet), then "Linked to 3 cards". Empty parts are
 * left out; `ago` turns an ISO time into words ("2 h ago").
 */
export const docMetaParts = (
  info: {
    readonly editedBy: { readonly name: string | null; readonly at: number; readonly uncommitted: boolean } | null;
    readonly linkedCards: ReadonlyArray<unknown>;
  },
  ago: (iso: string) => string,
): string[] => {
  const parts: string[] = [];
  if (info.editedBy !== null) {
    const who = info.editedBy.uncommitted || info.editedBy.name === null ? "Edited here" : `Edited by ${info.editedBy.name}`;
    parts.push(`${who} · ${ago(new Date(info.editedBy.at).toISOString())}`);
  }
  const n = info.linkedCards.length;
  if (n > 0) parts.push(`Linked to ${n} ${n === 1 ? "card" : "cards"}`);
  return parts;
};

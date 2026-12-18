import { BOARD_COLUMN_LABELS, type BoardColumn, type DocInfo, type EditorFile } from "@aftermath/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import { RichMarkdown } from "@/markdown/rich-markdown";
import { longAgo } from "@/shell/sidebar-details";
import { openCardTarget } from "@/spotlight/openers";
import { type DocNode, buildDocTree, docMetaParts, readMinutes, searchPages, splitTitle, titleFromName, trailTo } from "./docs-tree";

/*
 * Docs (UI v3 `DocsSlack`, spec Goal 7, card 5): every project's Markdown
 * pages in one dock panel. The left column lists each project's pages (its README and `docs/`,
 * docs-tree.ts) with a search over them; the right column shows the chosen page, rendered, with
 * a breadcrumb, its read time and Edit. Pages are files in the project's checkout, read and
 * written through the editor's RPCs, so an edit here is an edit to the repo.
 */

const PROJECT_TARGET = { kind: "project" } as const;

interface ProjectDocs {
  readonly id: string;
  readonly name: string;
  /** null while loading. */
  readonly tree: ReadonlyArray<DocNode> | null;
  readonly failed: boolean;
  /** The project has more files than the list returns: some pages may be missing. */
  readonly truncated: boolean;
  /** Why the last + failed, until the next one. */
  readonly newPageError: string | null;
}

interface Selected {
  readonly projectId: string;
  readonly path: string;
}

type Page =
  | { readonly state: "loading" }
  | { readonly state: "failed"; readonly message: string }
  | { readonly state: "ready"; readonly content: string; readonly etag: string | null };

const COPY = {
  search: "Search docs",
  newPage: "New page",
  noResults: "No pages match.",
  noDocsTitle: "No docs yet",
  noDocs: "A project's README.md and the Markdown files under its docs/ folder show here.",
  pick: "Pick a page",
  pickHint: "Choose a page on the left to read it.",
  loadFailed: "Could not load this project's pages.",
  readFailed: "Could not read this page.",
  notText: "This page is not text, or too large to show here.",
  edit: "Edit",
  save: "Save",
  cancel: "Cancel",
  conflict: "The file changed on disk since it was opened. Copy your text, then reopen the page.",
  saveFailed: "Could not save the page.",
  truncated: "This project has too many files to list them all: some pages may be missing.",
  newPageFailed: "Could not make a new page.",
} as const;

/** How many `docs/untitled-N.md` names + tries when one it picked already exists (a truncated list). */
const NEW_PAGE_TRIES = 5;

const errorMessage = (error: unknown, fallback: string): string => {
  const e = error as { _tag?: string; reason?: string; message?: string };
  if (e._tag === "EditorRefused" && e.reason === "conflict") return COPY.conflict;
  if (e._tag === "EditorRefused" && typeof e.message === "string" && e.message !== "") return e.message;
  return fallback;
};

const fileToPage = (file: EditorFile): Page =>
  file.kind === "text" ? { state: "ready", content: file.content, etag: file.etag } : { state: "failed", message: COPY.notText };

/** `docs/untitled.md`, else `docs/untitled-2.md`, … : the first name no page has (nor `also`). */
const freeName = (tree: ReadonlyArray<DocNode>, also: ReadonlySet<string> = new Set()): string => {
  const taken = new Set<string>(also);
  const walk = (nodes: ReadonlyArray<DocNode>): void => {
    for (const n of nodes) {
      if (n.path !== null) taken.add(n.path.toLowerCase());
      walk(n.children);
    }
  };
  walk(tree);
  for (let i = 1; ; i++) {
    const path = i === 1 ? "docs/untitled.md" : `docs/untitled-${i}.md`;
    if (!taken.has(path)) return path;
  }
};

export function DocsPanel() {
  const workspace = useWorkspace();
  const projects = useMemo(
    () => (workspace?.projects ?? []).map(({ project }) => ({ id: project.id, name: project.name })),
    [workspace],
  );
  const projectKey = projects.map((p) => p.id).join(",");
  const [docs, setDocs] = useState<ReadonlyMap<string, ProjectDocs>>(new Map());
  const [selected, setSelected] = useState<Selected | null>(null);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [page, setPage] = useState<Page>({ state: "loading" });
  const [editing, setEditing] = useState<{ readonly text: string; readonly error: string | null; readonly saving: boolean } | null>(null);
  /** The page just made with +: it opens to edit once read. */
  const editOnRead = useRef<string | null>(null);
  /** P8c: the chosen page's last editor and linked cards; null until read (or when the read failed). */
  const [info, setInfo] = useState<DocInfo | null>(null);

  const loadProject = useCallback(async (id: string, name: string): Promise<ReadonlyArray<DocNode> | null> => {
    const r = await call((c) => c.EditorListFiles({ projectId: id, target: PROJECT_TARGET }));
    const tree = r.ok ? buildDocTree(r.value.paths) : null;
    const truncated = r.ok && r.value.truncated;
    setDocs((m) => new Map(m).set(id, { id, name, tree: tree ?? [], failed: !r.ok, truncated, newPageError: null }));
    return tree;
  }, []);

  const setNewPageError = (id: string, newPageError: string | null): void =>
    setDocs((m) => {
      const d = m.get(id);
      return d === undefined || d.newPageError === newPageError ? m : new Map(m).set(id, { ...d, newPageError });
    });

  useEffect(() => {
    for (const p of projects) void loadProject(p.id, p.name);
    // `projectKey` names the project set; the list reloads when it changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectKey, loadProject]);

  // Nothing chosen yet: the first project's first page.
  useEffect(() => {
    if (selected !== null) return;
    for (const p of projects) {
      const first = docs.get(p.id)?.tree?.find((n) => n.path !== null);
      if (first?.path != null) {
        setSelected({ projectId: p.id, path: first.path });
        return;
      }
    }
  }, [docs, projects, selected]);

  /** Bumped per read: a read that a later one overtook drops its answer. */
  const readSeq = useRef(0);
  const readPage = useCallback(async (s: Selected) => {
    const seq = ++readSeq.current;
    setPage({ state: "loading" });
    const r = await call((c) => c.EditorReadFile({ projectId: s.projectId, target: PROJECT_TARGET, path: s.path }));
    if (seq !== readSeq.current) return;
    const next: Page = r.ok ? fileToPage(r.value) : { state: "failed", message: errorMessage(r.error, COPY.readFailed) };
    setPage(next);
    if (editOnRead.current === s.path && next.state === "ready") setEditing({ text: next.content, error: null, saving: false });
    editOnRead.current = null;
  }, []);

  /** Bumped per info read, as `readSeq`. */
  const infoSeq = useRef(0);
  const readInfo = useCallback(async (s: Selected) => {
    const seq = ++infoSeq.current;
    setInfo(null);
    const r = await call((c) => c.EditorDocInfo({ projectId: s.projectId, target: PROJECT_TARGET, path: s.path }));
    if (seq === infoSeq.current && r.ok) setInfo(r.value);
  }, []);

  useEffect(() => {
    setEditing(null);
    if (selected !== null) {
      void readPage(selected);
      void readInfo(selected);
    }
  }, [selected, readPage, readInfo]);

  const select = (projectId: string, path: string): void => {
    if (selected?.projectId === projectId && selected.path === path) return;
    setSelected({ projectId, path });
  };

  const newPage = async (p: { readonly id: string; readonly name: string }): Promise<void> => {
    setNewPageError(p.id, null);
    const tree = docs.get(p.id)?.tree ?? [];
    const content = "# Untitled\n\n";
    // A truncated list may not show an existing `untitled` page: on "exists", try the next name.
    const tried = new Set<string>();
    let path = freeName(tree);
    for (let attempt = 1; ; attempt++) {
      const target = path;
      const r = await call((c) => c.EditorWriteFile({ projectId: p.id, target: PROJECT_TARGET, path: target, content, ifMatch: null }));
      if (r.ok) break;
      const e = r.error as { _tag?: string; reason?: string };
      if (e._tag !== "EditorRefused" || e.reason !== "exists" || attempt >= NEW_PAGE_TRIES) {
        setNewPageError(p.id, errorMessage(r.error, COPY.newPageFailed));
        return;
      }
      tried.add(path.toLowerCase());
      path = freeName(tree, tried);
    }
    await loadProject(p.id, p.name);
    editOnRead.current = path;
    setSelected({ projectId: p.id, path });
  };

  const save = async (): Promise<void> => {
    if (selected === null || editing === null || page.state !== "ready") return;
    setEditing({ ...editing, saving: true, error: null });
    const text = editing.text;
    const r = await call((c) =>
      c.EditorWriteFile({ projectId: selected.projectId, target: PROJECT_TARGET, path: selected.path, content: text, ifMatch: page.etag }),
    );
    if (!r.ok) {
      setEditing({ text, saving: false, error: errorMessage(r.error, COPY.saveFailed) });
      return;
    }
    setPage({ state: "ready", content: text, etag: r.value.etag });
    setEditing(null);
    void readInfo(selected);
  };

  const toggle = (key: string): void =>
    setOpen((s) => {
      const next = new Set(s);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const selectedProject = selected === null ? undefined : docs.get(selected.projectId);
  const trail = selected === null || selectedProject?.tree == null ? [] : trailTo(selectedProject.tree, selected.path);
  const fallbackTitle = trail[trail.length - 1] ?? (selected === null ? "" : titleFromName(selected.path.split("/").pop() ?? ""));
  const anyPages = [...docs.values()].some((d) => (d.tree?.length ?? 0) > 0);
  const loading = projects.some((p) => !docs.has(p.id));

  return (
    <div data-testid="docs-panel" className="flex h-full min-h-0 bg-bg">
      <nav aria-label="Pages" className="flex w-60 shrink-0 flex-col gap-px overflow-y-auto border-r border-sidebar-line bg-s3-side px-2 py-3">
        <label className="mb-2 flex h-8 shrink-0 items-center gap-2 rounded-lg border border-sidebar-line bg-surface px-2.5 text-ui-sm text-s3-muted focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50">
          <Icon name="search" size="auto" aria-hidden="true" className="size-3" />
          <span className="sr-only">{COPY.search}</span>
          <input
            data-testid="docs-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={COPY.search}
            className="min-w-0 flex-1 border-0 bg-transparent text-text outline-none placeholder:text-s3-muted"
          />
        </label>
        {projects.map((p, i) => {
          const d = docs.get(p.id);
          const results = query.trim() === "" || d?.tree == null ? null : searchPages(d.tree, query);
          if (results !== null && results.length === 0) return null;
          return (
            <div key={p.id} data-testid="docs-project" data-project-id={p.id} className="flex flex-col gap-px">
              <div className={cn("flex h-7 items-center gap-2 pr-1 pl-2 text-ui-base font-medium text-s3-muted", i > 0 && "mt-2")}>
                <span className="min-w-0 flex-1 truncate">{p.name}</span>
                <Button
                  data-testid="docs-new-page"
                  variant="quiet"
                  size="icon-xs"
                  aria-label={`${COPY.newPage} in ${p.name}`}
                  className="size-5.5"
                  onClick={() => void newPage(p)}
                >
                  <Icon name="add" size="auto" className="size-3" />
                </Button>
              </div>
              {d === undefined || d.tree === null ? (
                <Spinner className="mx-2 my-1 size-3.5 text-text-muted" />
              ) : d.failed ? (
                <p className="px-2 py-1 text-ui-sm text-text-muted">{COPY.loadFailed}</p>
              ) : results !== null ? (
                results.map((n) => (
                  <PageRow key={n.key} node={n} depth={0} open={open} selected={selected?.projectId === p.id ? selected.path : null} onToggle={toggle} onSelect={(path) => select(p.id, path)} flat />
                ))
              ) : (
                d.tree.map((n) => (
                  <PageRow key={n.key} node={n} depth={0} open={open} selected={selected?.projectId === p.id ? selected.path : null} onToggle={toggle} onSelect={(path) => select(p.id, path)} />
                ))
              )}
              {d?.newPageError != null ? (
                <p data-testid="docs-new-page-error" role="alert" className="px-2 py-1 text-ui-sm text-danger-text">
                  {d.newPageError}
                </p>
              ) : null}
              {d?.truncated === true ? (
                <p data-testid="docs-truncated" className="px-2 py-1 text-ui-sm text-text-muted">{COPY.truncated}</p>
              ) : null}
            </div>
          );
        })}
        {query.trim() !== "" && [...docs.values()].every((d) => d.tree === null || searchPages(d.tree, query).length === 0) ? (
          <p data-testid="docs-no-results" className="px-2 py-1 text-ui-sm text-text-muted">{COPY.noResults}</p>
        ) : null}
      </nav>
      <article className="min-w-0 flex-1 overflow-y-auto">
        {selected === null ? (
          <div className="flex h-full items-center justify-center p-6">
            {loading ? <Spinner className="size-5 text-text-muted" /> : anyPages ? (
              <EmptyState icon="docs" title={COPY.pick} description={COPY.pickHint} />
            ) : (
              <EmptyState icon="docs" title={COPY.noDocsTitle} description={COPY.noDocs} />
            )}
          </div>
        ) : (
          <div data-testid="docs-page" data-path={selected.path} className="mx-auto flex max-w-180 flex-col gap-4 px-7 pt-5.5 pb-16">
            <div className="flex items-center gap-1.5 text-ui-sm text-s3-muted">
              <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center gap-1.5">
                {[selectedProject?.name ?? "", ...trail].map((t, i, all) => (
                  <span key={`${i}-${t}`} className="flex min-w-0 items-center gap-1.5">
                    {i > 0 ? <Icon name="chevronRight" size="auto" aria-hidden="true" className="size-3 shrink-0" /> : null}
                    <span className={cn("truncate", i === all.length - 1 && "text-text")}>{t}</span>
                  </span>
                ))}
              </nav>
              {editing === null ? (
                <Button
                  data-testid="docs-edit"
                  variant="outline"
                  size="row"
                  className="px-3 font-semibold has-[>svg]:px-3"
                  disabled={page.state !== "ready"}
                  onClick={() => page.state === "ready" && setEditing({ text: page.content, error: null, saving: false })}
                >
                  <Icon name="edit" size="auto" className="size-3" />
                  {COPY.edit}
                </Button>
              ) : (
                <div className="flex items-center gap-2">
                  <Button data-testid="docs-cancel" variant="outline" size="row" className="px-3 font-semibold" disabled={editing.saving} onClick={() => setEditing(null)}>
                    {COPY.cancel}
                  </Button>
                  <Button data-testid="docs-save" variant="primary" size="row" className="px-3 font-semibold" disabled={editing.saving} onClick={() => void save()}>
                    {COPY.save}
                  </Button>
                </div>
              )}
            </div>
            <PageBody
              page={page}
              path={selected.path}
              fallbackTitle={fallbackTitle}
              info={info}
              onOpenCard={(cardId) => openCardTarget(cardId, selected.projectId)}
              editing={editing}
              onEdit={(text) => editing !== null && setEditing({ ...editing, text })}
            />
          </div>
        )}
      </article>
    </div>
  );
}

function PageBody({
  page,
  path,
  fallbackTitle,
  info,
  onOpenCard,
  editing,
  onEdit,
}: {
  readonly page: Page;
  readonly path: string;
  readonly fallbackTitle: string;
  readonly info: DocInfo | null;
  readonly onOpenCard: (cardId: string) => void;
  readonly editing: { readonly text: string; readonly error: string | null } | null;
  readonly onEdit: (text: string) => void;
}) {
  if (page.state === "loading") return <Spinner className="size-5 text-text-muted" />;
  if (page.state === "failed") {
    return (
      <p data-testid="docs-page-error" className="text-ui-base text-text-muted">
        {page.message}
      </p>
    );
  }
  if (editing !== null) {
    return (
      <div className="flex flex-col gap-2">
        {editing.error === null ? null : (
          <p data-testid="docs-save-error" role="alert" className="text-ui-sm text-danger-text">
            {editing.error}
          </p>
        )}
        <Textarea
          data-testid="docs-editor"
          aria-label={`Edit ${path}`}
          value={editing.text}
          onChange={(e) => onEdit(e.target.value)}
          className="min-h-96 font-mono text-ui-sm leading-relaxed"
          autoFocus
        />
      </div>
    );
  }
  const { title, body } = splitTitle(page.content, fallbackTitle);
  return (
    <>
      <h1 data-testid="docs-title" className="docs-page-title mt-1 font-bold text-text">
        {title}
      </h1>
      <div className="flex items-center gap-1.5 text-ui-sm text-s3-muted">
        <span className="truncate font-mono">{path}</span>
        <span aria-hidden="true">·</span>
        <span className="shrink-0">{readMinutes(body)} min read</span>
        {info === null
          ? null
          : docMetaParts(info, (iso) => longAgo(iso, Date.now())).map((part) => (
              <span key={part} data-testid="docs-meta" className="contents">
                <span aria-hidden="true">·</span>
                <span className="shrink-0">{part}</span>
              </span>
            ))}
      </div>
      <div data-testid="docs-body" className="text-ui-reading">
        <RichMarkdown text={body} scopeId={`doc-${path}`} streaming={false} variant="card" />
      </div>
      {info === null || info.linkedCards.length === 0 ? null : (
        <section data-testid="docs-linked-cards" aria-label="Linked cards" className="flex flex-col gap-2 pt-2">
          <h3 className="text-ui-base font-bold text-text">Linked cards</h3>
          <div className="flex flex-col overflow-hidden rounded-panel bg-surface ring-1 ring-sidebar-line ring-inset">
            {info.linkedCards.map((card) => (
              <button
                key={card.cardId}
                type="button"
                data-testid="docs-linked-card"
                data-card-id={card.cardId}
                onClick={() => onOpenCard(card.cardId)}
                className="flex h-10 items-center gap-2.5 border-b border-sidebar-line px-3.5 text-left text-ui-base text-text outline-none last:border-b-0 hover:bg-s3-fill focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <Icon name="board" size="sm" aria-hidden="true" className="shrink-0 text-s3-muted" />
                <span className="shrink-0 font-mono text-ui-sm text-s3-muted">{card.key}</span>
                <span className="min-w-0 flex-1 truncate">{card.title}</span>
                <span className="shrink-0 text-ui-sm text-s3-muted">{BOARD_COLUMN_LABELS[card.column as BoardColumn] ?? card.column}</span>
              </button>
            ))}
          </div>
        </section>
      )}
    </>
  );
}

function PageRow({
  node,
  depth,
  open,
  selected,
  onToggle,
  onSelect,
  flat = false,
}: {
  readonly node: DocNode;
  readonly depth: number;
  readonly open: ReadonlySet<string>;
  readonly selected: string | null;
  readonly onToggle: (key: string) => void;
  readonly onSelect: (path: string) => void;
  readonly flat?: boolean;
}) {
  const hasChildren = !flat && node.children.length > 0;
  // A folder holding the chosen page is shown open, whatever the owner toggled.
  const holdsSelected = selected !== null && hasChildren && selected.startsWith(`${node.key}/`);
  const expanded = hasChildren && (open.has(node.key) || holdsSelected);
  const isSelected = node.path !== null && node.path === selected;
  const onClick = (): void => {
    if (node.path !== null) onSelect(node.path);
    else onToggle(node.key);
  };
  return (
    <>
      <div
        data-testid="docs-page-row"
        data-path={node.path ?? undefined}
        data-selected={isSelected ? "true" : undefined}
        className={cn(
          "group flex h-7.5 shrink-0 items-center gap-1.5 rounded-md pr-2 text-ui-base text-text",
          isSelected ? "bg-s3-fill-2" : "hover:bg-s3-fill",
        )}
        style={{ paddingLeft: 8 + depth * 14 }}
      >
        {hasChildren ? (
          <button
            type="button"
            aria-label={expanded ? `Collapse ${node.title}` : `Expand ${node.title}`}
            aria-expanded={expanded}
            onClick={() => onToggle(node.key)}
            className="flex size-3 shrink-0 items-center justify-center rounded-sm text-s3-muted outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <Icon name={expanded ? "chevronDown" : "chevronRight"} size="auto" className="size-3" aria-hidden="true" />
          </button>
        ) : (
          <span aria-hidden="true" className="w-3 shrink-0" />
        )}
        <button
          type="button"
          aria-current={isSelected ? "page" : undefined}
          onClick={onClick}
          className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <Icon name={node.path === null ? "folder" : "fileText"} size="sm" aria-hidden="true" className="shrink-0 text-s3-muted" />
          <span className="truncate">{node.title}</span>
        </button>
      </div>
      {expanded
        ? node.children.map((c) => (
            <PageRow key={c.key} node={c} depth={depth + 1} open={open} selected={selected} onToggle={onToggle} onSelect={onSelect} />
          ))
        : null}
    </>
  );
}

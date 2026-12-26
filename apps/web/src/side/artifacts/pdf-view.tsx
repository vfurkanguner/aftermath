import { type Artifact, PDF_COLOR_NAMES, PDF_COLORS, PDF_NOTE_MAX, type PdfColor, type PdfEdit, pdfFind, type PdfRect, pdfRects } from "@aftermath/contracts";
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { artifactPublished } from "@/data/artifacts";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { openKeyboardShortcuts } from "@/shell/keyboard-shortcuts-open";
import { DocFrame } from "./doc-frame";
import { download, fileNameOf, PDF_TYPE } from "./download";
import { openPdf, pageText, type PdfDoc } from "./pdf-js";
import { pdfAction, pdfKeyOf } from "./pdf-keys";
import { clampZoom, currentPage, drawnPages, fitScale, layoutOf, linesOn, pageAt, type PageSize, rectFrom, zoomStep } from "./pdf-layout";
import { type Hit, PdfPage } from "./pdf-page";
import { leavePdfPlace, type PdfPlace, usePdfPlace } from "./pdf-place";

/*
 * A PDF in the side panel: its pages under each other, to read, search, highlight and fill in. The
 * owner's changes and the agents' go into the file itself. A PDF of the project is shown by the same
 * view, without the means to change it.
 */

const FAILED = "Couldn't store your change. An agent may have changed the PDF meanwhile.";

export function PdfView({ artifact, version, old, attempt }: { artifact: Artifact; version: number; old: boolean; attempt: number }) {
  const { id, updatedMs } = artifact;
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(0);
  const line = useRef<Promise<unknown>>(Promise.resolve());
  const place = usePdfPlace(id);
  useEffect(() => {
    let stale = false;
    setFailed(false);
    void call((c) => c.GetPdf({ id, version })).then((r) => {
      if (stale) return;
      if (r.ok) setBytes(r.value.bytes);
      else setFailed(true);
    });
    return () => {
      stale = true;
    };
  }, [id, version, updatedMs, attempt]);
  const edit = useCallback(
    (edits: readonly PdfEdit[]): void => {
      setSaving((n) => n + 1);
      line.current = line.current.then(async () => {
        const r = await call((c) => c.EditPdf({ id, edits: [...edits] }));
        if (!r.ok) pushNoticeToast(FAILED);
        await artifactPublished(id);
        setSaving((n) => n - 1);
      });
    },
    [id],
  );
  return (
    <DocFrame loaded={bytes !== null && !failed} failed={failed}>
      {bytes === null ? null : <PdfBody title={artifact.title} bytes={bytes} saving={saving > 0} edit={old ? null : edit} place={place} onPlaced={(p) => leavePdfPlace(id, p)} />}
    </DocFrame>
  );
}

type Zoom = "fit" | number;
interface Found {
  readonly page: number;
  readonly rects: readonly PdfRect[];
}
interface Picked {
  readonly edits: ReadonlyArray<{ readonly page: number; readonly rects: readonly PdfRect[] }>;
  readonly text: string;
  /** Where its bar is, in the scrolled pages. */
  readonly x: number;
  readonly y: number;
}
interface Chapter {
  readonly title: string;
  readonly depth: number;
  readonly dest: unknown;
}

const chaptersOf = async (doc: PdfDoc): Promise<Chapter[]> => {
  type Node = NonNullable<Awaited<ReturnType<PdfDoc["getOutline"]>>>[number];
  const out: Chapter[] = [];
  const visit = (nodes: readonly Node[], depth: number): void => {
    for (const node of nodes) {
      out.push({ title: node.title, depth, dest: node.dest });
      visit(node.items as readonly Node[], depth + 1);
    }
  };
  visit((await doc.getOutline()) ?? [], 0);
  return out;
};
const pageOfDest = async (doc: PdfDoc, dest: unknown): Promise<number | null> => {
  try {
    const at = typeof dest === "string" ? await doc.getDestination(dest) : (dest as unknown[] | null);
    const ref = at?.[0];
    if (typeof ref === "number") return ref + 1;
    return ref === null || ref === undefined ? null : (await doc.getPageIndex(ref as Parameters<PdfDoc["getPageIndex"]>[0])) + 1;
  } catch {
    return null;
  }
};

export function PdfBody({
  title,
  bytes,
  saving = false,
  edit,
  place,
  onPlaced,
}: {
  title: string;
  bytes: Uint8Array;
  saving?: boolean;
  edit: ((edits: readonly PdfEdit[]) => void) | null;
  place?: PdfPlace | undefined;
  onPlaced?: (place: PdfPlace) => void;
}) {
  const [doc, setDoc] = useState<PdfDoc | null>(null);
  const [sizes, setSizes] = useState<readonly PageSize[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [zoom, setZoom] = useState<Zoom>("fit");
  const [box, setBox] = useState({ width: 0, height: 0 });
  const [top, setTop] = useState(0);
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{ readonly of: string; readonly hits: readonly Found[]; readonly at: number } | null>(null);
  const [chapters, setChapters] = useState<readonly Chapter[]>([]);
  const [contents, setContents] = useState(false);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [typedPage, setTypedPage] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const view = useRef<HTMLDivElement>(null);
  const findBox = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let stale = false;
    let opened: PdfDoc | undefined;
    void openPdf(bytes)
      .then(async (d) => {
        opened = d;
        const all = await Promise.all(
          Array.from({ length: d.numPages }, async (_, i) => {
            const { width, height } = (await d.getPage(i + 1)).getViewport({ scale: 1 });
            return { width, height };
          }),
        );
        const outline = await chaptersOf(d).catch(() => []);
        if (stale) return;
        setProblem(null);
        setSizes(all);
        setChapters(outline);
        setPicked(null);
        setDoc(d);
      })
      .catch((e: unknown) => {
        if (!stale) setProblem((e as Error).name === "PasswordException" ? "This PDF is locked with a password." : "This file can't be shown as a PDF.");
      });
    return () => {
      stale = true;
      // The pages on screen are drawn from it until the next file's take their place.
      if (opened !== undefined) setTimeout(() => void opened?.loadingTask.destroy(), 5_000);
    };
  }, [bytes]);

  useLayoutEffect(() => {
    const el = view.current;
    if (el === null) return;
    const seen = new ResizeObserver(() => setBox({ width: el.clientWidth, height: el.clientHeight }));
    seen.observe(el);
    return () => seen.disconnect();
  }, [doc === null]);

  const scale = zoom === "fit" ? (box.width === 0 ? 1 : fitScale(sizes, box.width)) : zoom;
  const layout = useMemo(() => layoutOf(sizes, scale), [sizes, scale]);
  const page = sizes.length === 0 ? 0 : currentPage(layout, top, box.height);
  const [from, to] = sizes.length === 0 ? [0, -1] : drawnPages(layout.tops, top, box.height);

  // A zoom keeps the place on the page that is read.
  const last = useRef({ scale, tops: layout.tops });
  useLayoutEffect(() => {
    const before = last.current;
    last.current = { scale, tops: layout.tops };
    const el = view.current;
    if (el === null || before.scale === scale || before.tops.length === 0) return;
    const at = pageAt(before.tops, el.scrollTop);
    el.scrollTop = layout.tops[Math.min(at, layout.tops.length - 1)]! + (el.scrollTop - before.tops[at]!) * (scale / before.scale);
    setPicked(null);
  }, [scale, layout]);

  /** `y`: down the page, in the PDF's points from its top. */
  const goTo = useCallback(
    (n: number, y = 0): void => {
      const el = view.current;
      if (el === null || layout.tops.length === 0) return;
      const i = Math.min(layout.tops.length, Math.max(1, n)) - 1;
      el.scrollTop = Math.max(0, layout.tops[i]! - 8 + (y === 0 ? 0 : y * scale - el.clientHeight / 3));
      setTop(el.scrollTop);
    },
    [layout, scale],
  );
  const goToHit = useCallback((hit: Found): void => goTo(hit.page, sizes[hit.page - 1]!.height - (hit.rects[0]?.[3] ?? sizes[hit.page - 1]!.height)), [goTo, sizes]);
  const goToDest = useCallback(
    (dest: unknown): void => {
      if (doc !== null) void pageOfDest(doc, dest).then((n) => (n === null ? undefined : goTo(n)));
    },
    [doc, goTo],
  );

  // Found as it is typed; the pages not read yet are read on the way.
  const wanted = useRef<number | null>(null);
  const move = useRef(goToHit);
  move.current = goToHit;
  useEffect(() => {
    const q = query.trim();
    if (doc === null || q === "") {
      setFound(null);
      return;
    }
    let stale = false;
    const timer = setTimeout(async () => {
      const hits: Found[] = [];
      for (let n = 1; n <= doc.numPages; n++) {
        const text = await pageText(doc, n);
        if (stale) return;
        for (const range of pdfFind(text.text, q)) hits.push({ page: n, rects: pdfRects(text, range) });
      }
      const start = wanted.current ?? page + 1;
      wanted.current = null;
      const at = Math.max(0, hits.findIndex((h) => h.page >= start));
      setFound({ of: q, hits, at });
      if (hits[at] !== undefined) move.current(hits[at]);
    }, 120);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
    // `page` is where a search starts, not a reason for one.
  }, [doc, query]);
  const step = (by: 1 | -1): void => {
    if (found === null || found.hits.length === 0) return;
    const at = (found.at + by + found.hits.length) % found.hits.length;
    setFound({ ...found, at });
    goToHit(found.hits[at]!);
  };
  const closeFind = (): void => {
    setFinding(false);
    setQuery("");
    view.current?.focus({ preventScroll: true });
  };
  const hitsOn = (n: number): readonly Hit[] => found?.hits.flatMap((h, i) => (h.page === n ? [{ rects: h.rects, current: i === found.at }] : [])) ?? [];

  // Where an agent brings the owner, once there are pages to go to.
  const ready = doc !== null && box.width > 0;
  useEffect(() => {
    if (!ready || place === undefined) return;
    if (place.find === undefined) goTo(place.page);
    else {
      wanted.current = place.page;
      setFinding(true);
      setFound(null);
      setQuery(place.find);
      goTo(place.page);
    }
    onPlaced?.(place);
  }, [ready, place]);

  useEffect(() => {
    if (edit === null || doc === null) return;
    const read = (): void => {
      const el = view.current;
      const sel = window.getSelection();
      if (el === null || sel === null || sel.isCollapsed || sel.rangeCount === 0 || !el.contains(sel.anchorNode) || !el.contains(sel.focusNode)) {
        // The bar's own field takes the focus, not the words it is about.
        if (root.current?.querySelector("[data-pdf-picked]")?.contains(document.activeElement) !== true) setPicked(null);
        return;
      }
      const boxes = [...sel.getRangeAt(0).getClientRects()];
      const own = el.getBoundingClientRect();
      const edits: Array<{ page: number; rects: PdfRect[] }> = [];
      let at: { x: number; y: number } | null = null;
      for (const p of el.querySelectorAll<HTMLElement>("[data-page]")) {
        const n = Number(p.dataset["page"]);
        const size = sizes[n - 1];
        if (size === undefined) continue;
        const pageBox = p.getBoundingClientRect();
        const lines = linesOn(pageBox, boxes, scale);
        if (lines.length === 0) continue;
        edits.push({ page: n, rects: lines.map((l) => rectFrom([l.left, l.top, l.right, l.bottom])) });
        const end = lines.at(-1)!;
        at = { x: pageBox.left - own.left + el.scrollLeft + end.left * scale, y: pageBox.top - own.top + el.scrollTop + end.bottom * scale + 6 };
      }
      setPicked(at === null ? null : { edits, text: sel.toString(), x: Math.max(4, Math.min(at.x, el.scrollLeft + el.clientWidth - 236)), y: at.y });
    };
    // A selection is taken when it is made, not as it grows.
    const up = (): void => void setTimeout(read);
    const changed = (): void => {
      if (window.getSelection()?.isCollapsed !== false) read();
    };
    document.addEventListener("pointerup", up);
    document.addEventListener("keyup", up);
    document.addEventListener("selectionchange", changed);
    return () => {
      document.removeEventListener("pointerup", up);
      document.removeEventListener("keyup", up);
      document.removeEventListener("selectionchange", changed);
    };
  }, [edit === null, doc, sizes, scale]);
  const mark = (color: PdfColor, note: string): void => {
    if (picked === null || doc === null || edit === null) return;
    const { edits } = picked;
    setPicked(null);
    window.getSelection()?.removeAllRanges();
    void Promise.all(
      edits.map(async ({ page: n, rects }, i): Promise<PdfEdit> => {
        // From the page as it is seen, turned or cut, to the file's own points.
        const own = (await doc.getPage(n)).getViewport({ scale: 1 });
        const inFile = rects.map((r) => {
          const [x1 = 0, y1 = 0] = own.convertToPdfPoint(r[0], r[1]);
          const [x2 = 0, y2 = 0] = own.convertToPdfPoint(r[2], r[3]);
          return rectFrom([x1, y1, x2, y2]);
        });
        return { do: "mark", page: n, rects: inFile, color, note: i === 0 ? note : "" };
      }),
    ).then(edit);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const action = pdfAction(e);
    if (action === null) return;
    const writing = (e.target as Element).closest("input, textarea, select") !== null;
    if (writing && !(e.metaKey || e.ctrlKey)) return;
    if (action === "find") {
      setFinding(true);
      requestAnimationFrame(() => findBox.current?.select());
    } else if (action === "find-next") step(1);
    else if (action === "find-back") step(-1);
    else if (action === "zoom-in" || action === "zoom-out") setZoom(clampZoom(zoomStep(scale, action === "zoom-in" ? 1 : -1)));
    else if (action === "fit") setZoom("fit");
    else if (action === "actual-size") setZoom(1);
    else if (action === "next") goTo(page + 2);
    else if (action === "back") goTo(page);
    else if (action === "first") goTo(1);
    else if (action === "last") goTo(sizes.length);
    else openKeyboardShortcuts("PDF");
    e.preventDefault();
    e.stopPropagation();
  };

  if (problem !== null) {
    return (
      <p role="alert" data-testid="pdf-problem" className="p-8 text-center text-ui-sm text-text-muted">
        {problem}
      </p>
    );
  }
  if (doc === null) return <DocFrame loaded={false} failed={false}>{null}</DocFrame>;
  return (
    <div ref={root} data-testid="pdf" data-pdf-keys="" data-saving={saving} data-page-now={page + 1} data-pages={sizes.length} className="relative flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown}>
      <div role="toolbar" aria-label="PDF" className="flex shrink-0 flex-wrap items-center gap-0.5 border-b border-border px-2 py-1">
        {chapters.length === 0 ? null : <Tool icon="sidebar" label={contents ? "Hide contents" : "Contents"} testId="pdf-contents" on={contents} onClick={() => setContents(!contents)} />}
        <Tool icon="chevronUp" label={`Previous page (${pdfKeyOf("back")})`} testId="pdf-back" disabled={page === 0} onClick={() => goTo(page)} />
        <Tool icon="chevronDown" label={`Next page (${pdfKeyOf("next")})`} testId="pdf-next" disabled={page >= sizes.length - 1} onClick={() => goTo(page + 2)} />
        <input
          type="text"
          inputMode="numeric"
          aria-label="Page"
          data-testid="pdf-page-number"
          className="h-6 w-9 rounded-field border border-border bg-surface text-center text-ui-sm text-text tabular-nums outline-none focus-visible:border-ring"
          value={typedPage ?? String(page + 1)}
          onFocus={(e) => e.target.select()}
          onChange={(e) => setTypedPage(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              const n = Number(typedPage);
              if (Number.isInteger(n) && n > 0) goTo(n);
              e.currentTarget.blur();
            } else if (e.key === "Escape") e.currentTarget.blur();
          }}
          onBlur={() => setTypedPage(null)}
        />
        <span className="px-1 text-ui-sm whitespace-nowrap text-text-muted tabular-nums">of {sizes.length}</span>
        <span className="flex-1" />
        <Tool icon="minus" label={`Zoom out (${pdfKeyOf("zoom-out")})`} testId="pdf-zoom-out" onClick={() => setZoom(zoomStep(scale, -1))} />
        <Button type="button" variant="ghost" size="xs" data-testid="pdf-zoom" title={`Fit the width (${pdfKeyOf("fit")})`} className="w-12 tabular-nums" onClick={() => setZoom(zoom === "fit" ? 1 : "fit")}>
          {Math.round(scale * 100)}%
        </Button>
        <Tool icon="add" label={`Zoom in (${pdfKeyOf("zoom-in")})`} testId="pdf-zoom-in" onClick={() => setZoom(zoomStep(scale, 1))} />
        <Tool
          icon="search"
          label={`Find (${pdfKeyOf("find")})`}
          testId="pdf-find"
          on={finding}
          onClick={() => {
            if (finding) closeFind();
            else {
              setFinding(true);
              requestAnimationFrame(() => findBox.current?.focus());
            }
          }}
        />
        <Tool icon="download" label="Download" testId="pdf-download" onClick={() => download(`${fileNameOf(title, "Document")}.pdf`, bytes, PDF_TYPE)} />
      </div>
      {finding ? (
        <div role="search" className="flex shrink-0 items-center gap-0.5 border-b border-border px-2 py-1">
          <input
            ref={findBox}
            type="text"
            aria-label="Find in the PDF"
            placeholder="Find in the PDF"
            data-testid="pdf-find-text"
            className="h-6 min-w-0 flex-1 bg-transparent px-1 text-ui-sm text-text outline-none placeholder:text-text-muted"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") step(e.shiftKey ? -1 : 1);
              else if (e.key === "Escape") closeFind();
              else return;
              e.preventDefault();
              e.stopPropagation();
            }}
          />
          <span role="status" data-testid="pdf-find-count" className="px-1 text-ui-sm whitespace-nowrap text-text-muted tabular-nums">
            {found === null ? "" : found.hits.length === 0 ? "Not found" : `${found.at + 1} of ${found.hits.length}`}
          </span>
          <Tool icon="chevronUp" label={`Previous match (${pdfKeyOf("find-back")})`} testId="pdf-find-back" disabled={(found?.hits.length ?? 0) === 0} onClick={() => step(-1)} />
          <Tool icon="chevronDown" label={`Next match (${pdfKeyOf("find-next")})`} testId="pdf-find-next" disabled={(found?.hits.length ?? 0) === 0} onClick={() => step(1)} />
          <Tool icon="close" label="Close" testId="pdf-find-close" onClick={closeFind} />
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1">
        {contents ? (
          <nav aria-label="Contents" data-testid="pdf-chapters" className="w-2/5 max-w-60 shrink-0 overflow-y-auto border-r border-border py-1">
            {chapters.map((c, i) => (
              <button key={i} type="button" title={c.title} className="block w-full truncate py-1 pr-2 text-left text-ui-sm text-text-muted hover:bg-surface-hover hover:text-text" style={{ paddingLeft: 8 + Math.min(c.depth, 5) * 12 }} onClick={() => goToDest(c.dest)}>
                {c.title}
              </button>
            ))}
          </nav>
        ) : null}
        <div ref={view} data-testid="pdf-pages" tabIndex={0} role="document" aria-label={title} className="relative min-w-0 flex-1 overflow-auto bg-bg outline-none" onScroll={(e) => setTop(e.currentTarget.scrollTop)}>
          <div className="relative mx-auto" style={{ height: layout.height, width: Math.max(layout.width, box.width) }}>
            {box.width === 0 ? null : sizes.slice(from, to + 1).map((size, i) => <PdfPage key={from + i} doc={doc} n={from + i + 1} size={size} scale={scale} top={layout.tops[from + i]!} hits={hitsOn(from + i + 1)} edit={edit} onDest={goToDest} />)}
            {picked === null ? null : <PickedBar key={picked.text} x={picked.x} y={picked.y} text={picked.text} onMark={mark} />}
          </div>
        </div>
      </div>
    </div>
  );
}

function Tool({ icon, label, testId, on, disabled, onClick }: { icon: IconName; label: string; testId: string; on?: boolean; disabled?: boolean; onClick: () => void }): ReactNode {
  return (
    <Button type="button" variant="quiet" size="icon-xs" aria-label={label} title={label} aria-pressed={on} data-testid={testId} disabled={disabled} className={cn(on === true && "bg-surface-hover text-text")} onClick={onClick}>
      <Icon name={icon} size="sm" />
    </Button>
  );
}

/** What can be done with the words that are selected. */
function PickedBar({ x, y, text, onMark }: { x: number; y: number; text: string; onMark: (color: PdfColor, note: string) => void }) {
  const [note, setNote] = useState<string | null>(null);
  return (
    <div data-pdf-picked data-testid="pdf-picked" className="absolute z-20 flex w-max items-center gap-1 rounded-card border border-border bg-surface p-1 shadow-lg" style={{ left: x, top: y }}>
      {note === null ? (
        <>
          {PDF_COLOR_NAMES.map((c) => (
            // The press must not take the selection it is about.
            <button key={c} type="button" aria-label={`Highlight in ${c}`} title={`Highlight in ${c}`} data-testid={`pdf-mark-${c}`} className="flex size-6 items-center justify-center rounded-xs hover:bg-surface-hover" onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={() => onMark(c, "")}>
              <span className="size-4 rounded-full border border-border" style={{ backgroundColor: `rgb(${PDF_COLORS[c].join(" ")})` }} />
            </button>
          ))}
          <Button type="button" variant="ghost" size="xs" data-testid="pdf-mark-note" onMouseDown={(e) => e.preventDefault()} onClick={() => setNote("")}>
            Note
          </Button>
          <Button type="button" variant="ghost" size="xs" onMouseDown={(e) => e.preventDefault()} onClick={() => void navigator.clipboard.writeText(text).catch(() => undefined)}>
            Copy
          </Button>
        </>
      ) : (
        <form
          className="flex items-center gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            onMark("yellow", note);
          }}
        >
          <input autoFocus type="text" aria-label="Note" placeholder="Write a note" maxLength={PDF_NOTE_MAX} data-testid="pdf-note-input" className="h-6 w-40 bg-transparent px-1 text-ui-sm text-text outline-none placeholder:text-text-muted" value={note} onChange={(e) => setNote(e.target.value)} />
          <Button type="submit" variant="primary" size="xs" data-testid="pdf-note-save">
            Add
          </Button>
        </form>
      )}
    </div>
  );
}

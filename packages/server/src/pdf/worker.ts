import "./worker-quiet.js";
import { parentPort, workerData } from "node:worker_threads";
import { EditRefused, PDF_COLORS, type PdfEdit, pdfFind, pdfPages, type PdfPageText, pdfPageText, type PdfRect, pdfRects } from "@aftermath/contracts";
import * as pdfWorker from "pdfjs-dist/legacy/build/pdf.worker.mjs";
import { getDocument, type PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PdfAsk, PdfField, PdfInfo, PdfMark, PdfMessage, PdfOps, PdfPart } from "./protocol.js";

/*
 * One request on one PDF, in a thread of its own: a file made to hang or to fill the memory takes
 * this thread down, never the server (`pdf.ts` ends it on time). Bundled into one script by the
 * server's build (`vite.config.ts`), it has pdf.js's worker in the same thread and loads nothing.
 */

const HIGHLIGHT = 9;
const OUTLINE_MAX = 300;
const FIELDS_MAX = 500;
const MARKS_MAX = 500;
const EDITOR = "pdfjs_internal_editor_";

const post = (message: PdfMessage): void => parentPort!.postMessage(message);
const waiting = new Map<string, (bytes: Uint8Array) => void>();
parentPort!.on("message", ({ name, bytes }: { name: string; bytes: Uint8Array | null }) => {
  waiting.get(name)?.(bytes ?? new Uint8Array());
  waiting.delete(name);
});

class Data {
  fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    if (kind !== "cMapUrl") return Promise.reject(new Error("not needed for text"));
    return new Promise((resolve, reject) => {
      waiting.set(filename, (bytes) => (bytes.length === 0 ? reject(new Error("no such table")) : resolve(bytes)));
      post({ type: "cmap", name: filename });
    });
  }
}

(globalThis as unknown as Record<string, unknown>)["pdfjsWorker"] = pdfWorker;

const open = async (file: Uint8Array): Promise<PDFDocumentProxy> => {
  try {
    return await getDocument({ data: file.slice(), verbosity: 0, useSystemFonts: false, disableFontFace: true, useWorkerFetch: false, useWasm: false, cMapUrl: "cmaps/", BinaryDataFactory: Data }).promise;
  } catch (error) {
    if ((error as Error).name === "PasswordException") throw new EditRefused("This PDF is locked with a password. Aftermath can't open it: save a copy without the password first.");
    throw new EditRefused("This file is not a PDF that can be read.");
  }
};

const textOf = async (doc: PDFDocumentProxy, n: number): Promise<PdfPageText> => {
  const page = await doc.getPage(n);
  const { items } = await page.getTextContent();
  page.cleanup();
  return pdfPageText(items);
};

interface Widget {
  readonly id?: string;
  readonly type: string;
  readonly value?: unknown;
  readonly page?: number;
  readonly editable?: boolean;
  readonly hidden?: boolean;
  readonly charLimit?: number;
  readonly exportValues?: string;
  readonly multipleSelection?: boolean;
  readonly items?: ReadonlyArray<{ readonly exportValue: string; readonly displayValue: string }>;
}
const KINDS: Readonly<Record<string, PdfField["kind"]>> = { text: "text", checkbox: "checkbox", radiobutton: "radio", combobox: "choice", listbox: "choice" };

const widgetsOf = async (doc: PDFDocumentProxy): Promise<ReadonlyArray<{ readonly name: string; readonly kind: PdfField["kind"]; readonly widgets: ReadonlyArray<Widget & { readonly id: string }> }>> => {
  const all = await doc.getFieldObjects();
  if (all === null || all === undefined) return [];
  const entries = (all instanceof Map ? [...all] : Object.entries(all)) as ReadonlyArray<readonly [string, ReadonlyArray<Widget>]>;
  return entries.flatMap(([name, list]) => {
    const widgets = list.filter((w): w is Widget & { id: string } => typeof w.id === "string" && KINDS[w.type] !== undefined);
    const kind = KINDS[widgets[0]?.type ?? ""];
    return kind === undefined ? [] : [{ name, kind, widgets }];
  });
};
const optionsOf = (kind: PdfField["kind"], widgets: ReadonlyArray<Widget>): string[] =>
  kind === "choice" ? (widgets[0]?.items ?? []).map((i) => i.displayValue) : kind === "radio" ? widgets.flatMap((w) => (w.exportValues === undefined ? [] : [w.exportValues])) : [];

const fieldsOf = async (doc: PDFDocumentProxy): Promise<PdfField[]> =>
  (await widgetsOf(doc)).slice(0, FIELDS_MAX).map(({ name, kind, widgets }) => {
    const first = widgets[0]!;
    const raw = widgets.map((w) => w.value).find((v) => v !== undefined && v !== null && v !== "" && v !== "Off");
    const options = optionsOf(kind, widgets);
    return { name, kind, page: (first.page ?? 0) + 1, value: kind === "checkbox" ? (raw === undefined ? "off" : "on") : raw === undefined ? "" : String(raw), ...(options.length === 0 ? {} : { options }) };
  });

const fill = async (doc: PDFDocumentProxy, edits: ReadonlyArray<Extract<PdfEdit, { do: "fill" }>>): Promise<void> => {
  if (edits.length === 0) return;
  const fields = await widgetsOf(doc);
  const names = fields.map((f) => f.name);
  if (fields.length === 0) throw new EditRefused("This PDF has no form fields to fill.");
  for (const { field, value } of edits) {
    const found = fields.find((f) => f.name === field) ?? fields.find((f) => f.name.toLowerCase() === field.toLowerCase());
    if (found === undefined) throw new EditRefused(`There is no field "${field}". The fields: ${names.slice(0, 60).join(", ")}${names.length > 60 ? ", …" : ""}.`);
    const { kind, widgets } = found;
    if (widgets.every((w) => w.editable === false)) throw new EditRefused(`The field "${found.name}" is read only.`);
    const set = (id: string, v: unknown): void => doc.annotationStorage.setValue(id, { value: v });
    if (kind === "text") {
      const limit = widgets[0]!.charLimit ?? 0;
      if (limit > 0 && value.length > limit) throw new EditRefused(`The field "${found.name}" holds at most ${limit} characters.`);
      for (const w of widgets) set(w.id, value);
    } else if (kind === "checkbox") {
      const on = /^(on|true|yes|x|1)$/i.test(value.trim());
      if (!on && !/^(off|false|no|0|)$/i.test(value.trim())) throw new EditRefused(`The field "${found.name}" is a checkbox: on or off.`);
      for (const w of widgets) set(w.id, on);
    } else if (kind === "radio") {
      const chosen = widgets.find((w) => w.exportValues?.toLowerCase() === value.trim().toLowerCase());
      if (chosen === undefined) throw new EditRefused(`The field "${found.name}" takes one of: ${optionsOf(kind, widgets).join(", ")}.`);
      for (const w of widgets) set(w.id, w === chosen);
    } else {
      const items = widgets[0]!.items ?? [];
      const chosen = items.find((i) => [i.displayValue, i.exportValue].some((v) => v.toLowerCase() === value.trim().toLowerCase()));
      if (chosen === undefined && value.trim() !== "") throw new EditRefused(`The field "${found.name}" takes one of: ${optionsOf(kind, widgets).join(", ")}.`);
      for (const w of widgets) set(w.id, chosen?.exportValue ?? "");
    }
  }
};

interface MarkAnnotation {
  readonly id: string;
  readonly annotationType: number;
  readonly pageIndex?: number;
  readonly popupRef?: string;
  readonly rect: ReadonlyArray<number>;
  readonly quadPoints?: ArrayLike<number> | null;
  readonly contentsObj?: { readonly str: string };
}

const marksOf = async (doc: PDFDocumentProxy): Promise<PdfMark[]> => {
  const out: PdfMark[] = [];
  const found = (await doc.getAnnotationsByType(new Set([HIGHLIGHT]), new Set())) as ReadonlyArray<MarkAnnotation> | null;
  const texts = new Map<number, PdfPageText>();
  for (const mark of (found ?? []).slice(0, MARKS_MAX)) {
    const page = (mark.pageIndex ?? 0) + 1;
    if (!texts.has(page)) texts.set(page, await textOf(doc, page));
    out.push({ id: mark.id, page, text: under(texts.get(page)!, mark), note: mark.contentsObj?.str ?? "" });
  }
  return out.sort((a, b) => a.page - b.page);
};
/** The words a highlight covers. */
const under = (text: PdfPageText, mark: MarkAnnotation): string => {
  const q = Array.from(mark.quadPoints ?? []);
  const boxes: PdfRect[] = [];
  for (let i = 0; i + 7 < q.length; i += 8) {
    const xs = [q[i]!, q[i + 2]!, q[i + 4]!, q[i + 6]!];
    const ys = [q[i + 1]!, q[i + 3]!, q[i + 5]!, q[i + 7]!];
    boxes.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
  }
  let out = "";
  for (const { at, item } of text.items) {
    for (const m of item.str.matchAll(/\S+/g)) {
      const box = pdfRects(text, { start: at + m.index, end: at + m.index + m[0].length })[0];
      if (box === undefined) continue;
      const x = (box[0] + box[2]) / 2;
      const y = (box[1] + box[3]) / 2;
      if (boxes.some((b) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3])) out += `${out === "" ? "" : " "}${m[0]}`;
    }
  }
  return out.slice(0, 300);
};

const outlineOf = async (doc: PDFDocumentProxy): Promise<PdfInfo["outline"]> => {
  type Node = NonNullable<Awaited<ReturnType<PDFDocumentProxy["getOutline"]>>>[number];
  const out: Array<PdfInfo["outline"][number]> = [];
  const visit = async (nodes: ReadonlyArray<Node>, depth: number): Promise<void> => {
    for (const node of nodes) {
      if (out.length >= OUTLINE_MAX) return;
      let page: number | null = null;
      try {
        const dest = typeof node.dest === "string" ? await doc.getDestination(node.dest) : node.dest;
        const ref: unknown = dest?.[0];
        if (typeof ref === "number") page = ref + 1;
        else if (ref !== null && ref !== undefined) page = (await doc.getPageIndex(ref as Parameters<PDFDocumentProxy["getPageIndex"]>[0])) + 1;
      } catch {
        // A chapter that points nowhere still has its name.
      }
      out.push({ title: node.title.replace(/\s+/g, " ").trim().slice(0, 200), depth, page });
      await visit(node.items as ReadonlyArray<Node>, depth + 1);
    }
  };
  await visit((await doc.getOutline()) ?? [], 0);
  return out;
};

const info = async (doc: PDFDocumentProxy): Promise<PdfInfo> => {
  const meta = (await doc.getMetadata().catch(() => null))?.info as { Title?: unknown; IsSignaturesPresent?: unknown } | undefined;
  const { width, height } = (await doc.getPage(1)).getViewport({ scale: 1 });
  return {
    pages: doc.numPages,
    title: typeof meta?.Title === "string" ? meta.Title.trim().slice(0, 200) : "",
    size: [Math.round(width), Math.round(height)],
    outline: await outlineOf(doc),
    fields: await fieldsOf(doc),
    marks: await marksOf(doc),
    signed: meta?.IsSignaturesPresent === true,
  };
};

const text = async (doc: PDFDocumentProxy, ask: PdfOps["text"]["ask"]): Promise<PdfOps["text"]["answer"]> => {
  const wanted = pdfPages(ask.pages, doc.numPages);
  if (wanted === null) throw new EditRefused(`pages must be like 1-3, 7, within 1 to ${doc.numPages}.`);
  const pages: Array<{ page: number; text: string }> = [];
  let left = ask.max;
  for (const page of wanted) {
    if (left <= 0) return { count: doc.numPages, pages, next: page };
    const whole = (await textOf(doc, page)).text.trim();
    pages.push({ page, text: whole.length > left && pages.length === 0 ? `${whole.slice(0, left)}…` : whole });
    left -= whole.length;
  }
  return { count: doc.numPages, pages, next: null };
};

const find = async (doc: PDFDocumentProxy, ask: PdfOps["find"]["ask"]): Promise<PdfOps["find"]["answer"]> => {
  const hits: Array<{ page: number; around: string }> = [];
  let total = 0;
  for (let page = 1; page <= doc.numPages; page++) {
    const whole = (await textOf(doc, page)).text;
    for (const r of pdfFind(whole, ask.query)) {
      total++;
      if (hits.length < ask.max) hits.push({ page, around: whole.slice(Math.max(0, r.start - 80), r.end + 120).replace(/\s+/g, " ").trim() });
    }
  }
  return { total, hits };
};

const edit = async (doc: PDFDocumentProxy, edits: ReadonlyArray<PdfEdit>): Promise<PdfOps["edit"]["answer"]> => {
  let marked = 0;
  let key = 0;
  const highlight = (pageIndex: number, rects: ReadonlyArray<PdfRect>, by: Extract<PdfEdit, { do: "mark" }>): void => {
    if (rects.length === 0) return;
    marked++;
    const all: PdfRect = [Math.min(...rects.map((r) => r[0])), Math.min(...rects.map((r) => r[1])), Math.max(...rects.map((r) => r[2])), Math.max(...rects.map((r) => r[3]))];
    doc.annotationStorage.setValue(`${EDITOR}${key++}`, {
      annotationType: HIGHLIGHT,
      color: PDF_COLORS[by.color],
      opacity: 1,
      pageIndex,
      rotation: 0,
      rect: all,
      quadPoints: rects.flatMap(([l, b, r, t]) => [l, t, r, t, l, b, r, b]),
      outlines: rects.map(([l, b, r, t]) => [l, b, l, t, r, t, r, b]),
      structTreeParentId: null,
      ...(by.note.trim() === "" ? {} : { popup: { contents: by.note.trim(), deleted: false, rect: [all[2], all[3] - 20, all[2] + 180, all[3]] } }),
    });
  };
  const pageOf = (page: number): number => {
    if (!Number.isInteger(page) || page < 1 || page > doc.numPages) throw new EditRefused(`There is no page ${page}: the PDF has ${doc.numPages}.`);
    return page;
  };
  await fill(doc, edits.filter((e) => e.do === "fill"));
  for (const e of edits) {
    if (e.do === "unmark") {
      const page = await doc.getPage(pageOf(e.page));
      const old = ((await page.getAnnotations()) as ReadonlyArray<MarkAnnotation>).find((a) => a.id === e.mark && a.annotationType === HIGHLIGHT);
      if (old === undefined) throw new EditRefused(`There is no highlight ${e.mark} on page ${e.page}.`);
      doc.annotationStorage.setValue(`${EDITOR}${key++}`, { annotationType: HIGHLIGHT, deleted: true, id: old.id, pageIndex: e.page - 1, popupRef: old.popupRef ?? "" });
    } else if (e.do === "mark") {
      if (e.rects !== undefined) {
        if (e.rects.flat().some((n) => !Number.isFinite(n))) throw new EditRefused("A highlight needs its place on the page.");
        highlight(pageOf(e.page ?? 1) - 1, e.rects, e);
        continue;
      }
      const from = e.page === undefined ? 1 : pageOf(e.page);
      let here = 0;
      for (let n = from; n <= (e.page === undefined ? doc.numPages : from); n++) {
        const page = await textOf(doc, n);
        for (const range of pdfFind(page.text, e.text ?? "", MARKS_MAX)) {
          if (++here > MARKS_MAX) throw new EditRefused(`"${e.text}" is there more than ${MARKS_MAX} times: name a page, or mark a longer phrase.`);
          highlight(n - 1, pdfRects(page, range), e);
        }
      }
      if (here === 0) throw new EditRefused(`"${e.text ?? ""}" is not ${e.page === undefined ? "in this PDF" : `on page ${e.page}`}. Give the words exactly as pdf_read shows them.`);
    }
  }
  return { file: await doc.saveDocument(), marked };
};

const arrange = async (doc: PDFDocumentProxy, parts: ReadonlyArray<PdfPart>): Promise<PdfOps["arrange"]["answer"]> => {
  // Every page of the outcome in turn, then per file: pdf.js takes a file's pages in the file's own order, each with its place.
  const files: Array<{ readonly file: Uint8Array | null; readonly at: Array<{ readonly from: number; readonly to: number }> }> = [];
  let to = 0;
  for (const part of parts) {
    const from = part.file === undefined ? doc : await open(part.file);
    const pages = pdfPages(part.pages ?? "1-", from.numPages);
    if (pages === null) throw new EditRefused(`pages "${part.pages}" must be like 1-3, 7, within 1 to ${from.numPages}.`);
    for (const page of pages) {
      // A page taken twice is a second copy of its file's.
      let into = files.find((f) => f.file === (part.file ?? null) && !f.at.some((p) => p.from === page - 1));
      if (into === undefined) files.push((into = { file: part.file ?? null, at: [] }));
      into.at.push({ from: page - 1, to: to++ });
    }
    if (from !== doc) await from.loadingTask.destroy();
  }
  if (to === 0) throw new EditRefused("A PDF needs at least one page.");
  const file = await doc.extractPages(
    files.map(({ file: document, at }) => {
      const sorted = [...at].sort((a, b) => a.from - b.from);
      return { document, includePages: sorted.map((p) => p.from), pageIndices: sorted.map((p) => p.to) };
    }),
  );
  return { file, pages: to };
};

const run = async (ask: PdfAsk): Promise<unknown> => {
  const doc = await open(ask.file);
  switch (ask.op) {
    case "info":
      return info(doc);
    case "text":
      return text(doc, ask);
    case "find":
      return find(doc, ask);
    case "edit":
      return edit(doc, ask.edits);
    case "arrange":
      return arrange(doc, ask.parts);
  }
};

run(workerData as PdfAsk).then(
  (answer) => post({ type: "done", answer }),
  (error: unknown) => post(error instanceof EditRefused ? { type: "refused", message: error.message } : { type: "failed", message: String((error as Error)?.message ?? error) }),
);

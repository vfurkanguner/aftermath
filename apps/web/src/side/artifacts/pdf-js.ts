import { type PdfPageText, pdfPageText } from "@aftermath/contracts";
import type { PDFDocumentProxy, PDFWorker } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

/*
 * pdf.js, loaded with the first PDF. The app's page reads no file by URL (its CSP), so what pdf.js
 * would fetch while it draws (character tables, the standard fonts, two picture decoders) comes as
 * chunks of the app's own code, loaded when a file needs them.
 */

type Lib = typeof import("pdfjs-dist");
export type PdfDoc = PDFDocumentProxy;

const data = {
  cMapUrl: () => import("./pdf-cmaps"),
  standardFontDataUrl: () => import("./pdf-fonts"),
  wasmUrl: () => import("./pdf-pictures"),
};

class BundledData {
  async fetch({ kind, filename }: { kind: keyof typeof data; filename: string }): Promise<Uint8Array> {
    const { files } = await data[kind]();
    const url = Object.entries(files).find(([path]) => path.endsWith(`/${filename}`))?.[1];
    if (url === undefined) throw new Error(`pdf: no ${filename}`);
    return Uint8Array.from(atob(url.slice(url.indexOf(",") + 1)), (c) => c.charCodeAt(0));
  }
}

let lib: Promise<Lib> | undefined;
export const pdfLib = (): Promise<Lib> => (lib ??= import("pdfjs-dist"));
/** One for every PDF. Made here: pdf.js would start it from a blob, which the CSP refuses. (Its types leave the port out.) */
let worker: PDFWorker | undefined;

/** Rejects when the bytes are no PDF, or one locked with a password. */
export const openPdf = async (bytes: Uint8Array): Promise<PdfDoc> => {
  const { getDocument, PDFWorker: Pdfs } = await pdfLib();
  worker ??= new Pdfs({ port: new Worker(workerUrl, { type: "module" }) as unknown as null });
  return getDocument({ data: bytes.slice(), worker, verbosity: 0, useWorkerFetch: false, cMapUrl: "cmaps/", standardFontDataUrl: "fonts/", wasmUrl: "wasm/", BinaryDataFactory: BundledData, enableXfa: false }).promise;
};

const texts = new WeakMap<PdfDoc, Map<number, Promise<PdfPageText>>>();
/** A page's text (from 1), read once. */
export const pageText = (doc: PdfDoc, n: number): Promise<PdfPageText> => {
  let of = texts.get(doc);
  if (of === undefined) texts.set(doc, (of = new Map()));
  let text = of.get(n);
  if (text === undefined) of.set(n, (text = doc.getPage(n).then((p) => p.getTextContent()).then((c) => pdfPageText(c.items))));
  return text;
};

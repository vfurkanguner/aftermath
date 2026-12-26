import type { PdfEdit } from "@aftermath/contracts";

/* What the PDF worker is asked and what it answers. The file's bytes go with each request: it keeps nothing. */

export interface PdfField {
  readonly name: string;
  readonly kind: "text" | "checkbox" | "choice" | "radio";
  readonly page: number;
  readonly value: string;
  readonly options?: ReadonlyArray<string>;
}
export interface PdfMark {
  readonly id: string;
  readonly page: number;
  readonly text: string;
  readonly note: string;
}
export interface PdfInfo {
  readonly pages: number;
  readonly title: string;
  /** The first page's size, in points. */
  readonly size: readonly [number, number];
  readonly outline: ReadonlyArray<{ readonly title: string; readonly depth: number; readonly page: number | null }>;
  readonly fields: ReadonlyArray<PdfField>;
  readonly marks: ReadonlyArray<PdfMark>;
  readonly signed: boolean;
}
export interface PdfHit {
  readonly page: number;
  /** The words around it. */
  readonly around: string;
}
/** Pages of one file, in the order given; without a file of its own, of the document itself. */
export interface PdfPart {
  readonly file?: Uint8Array;
  /** As people write them (`1-3, 7`); absent: every page. */
  readonly pages?: string;
}

export interface PdfOps {
  readonly info: { readonly ask: object; readonly answer: PdfInfo };
  readonly text: { readonly ask: { readonly pages: string; readonly max: number }; readonly answer: { readonly count: number; readonly pages: ReadonlyArray<{ readonly page: number; readonly text: string }>; readonly next: number | null } };
  readonly find: { readonly ask: { readonly query: string; readonly max: number }; readonly answer: { readonly total: number; readonly hits: ReadonlyArray<PdfHit> } };
  readonly edit: { readonly ask: { readonly edits: ReadonlyArray<PdfEdit> }; readonly answer: { readonly file: Uint8Array; readonly marked: number } };
  readonly arrange: { readonly ask: { readonly parts: ReadonlyArray<PdfPart> }; readonly answer: { readonly file: Uint8Array; readonly pages: number } };
}
export type PdfOp = keyof PdfOps;
export type PdfAsk<O extends PdfOp = PdfOp> = O extends PdfOp ? { readonly op: O; readonly file: Uint8Array } & PdfOps[O]["ask"] : never;

export type PdfMessage =
  | { readonly type: "done"; readonly answer: unknown }
  /** What the asker can act on. */
  | { readonly type: "refused"; readonly message: string }
  | { readonly type: "failed"; readonly message: string }
  /** A table of characters it needs to read the text (Chinese, Japanese and Korean files). */
  | { readonly type: "cmap"; readonly name: string };

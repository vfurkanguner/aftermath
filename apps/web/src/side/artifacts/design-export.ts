import { ArtifactFailed, designCopyPrompt, type DesignTweak, type ExportedFile, type ExportKind, type ExportScale, type GrantedScreen } from "@aftermath/contracts";
import { pushNoticeToast } from "@/board/toast-store";
import { call } from "@/data/connection";
import { download, fileNameOf, PDF_TYPE } from "./download";

/* An artifact, a screen or one element of it as a file, or on the clipboard. */

export interface ExportOf {
  readonly id: string;
  readonly version: number;
  /** A design's screens, by id; none named: every one that shows. */
  readonly screens?: readonly string[];
  readonly selector?: string;
  /** A PNG's pixels to a CSS pixel; absent: 2. */
  readonly scale?: ExportScale;
  /** Without the page's own background. */
  readonly clear?: boolean;
}
export type SaveOptions = Pick<ExportOf, "screens" | "scale" | "clear">;
export const EXPORT_NAMES: Readonly<Record<ExportKind, string>> = { png: "PNG", svg: "SVG", html: "HTML", zip: "Zip" };
/** What a design is saved as: the exports, and the print. */
export type FileKind = ExportKind | "pdf";
export const FILE_KINDS: readonly FileKind[] = ["png", "svg", "pdf", "html", "zip"];
export const FILE_NAMES: Readonly<Record<FileKind, string>> = { ...EXPORT_NAMES, pdf: "PDF" };

/** The largest side of a picture (`PICTURE_MAX` in the desktop's print.ts); a larger one is made smaller. */
const PICTURE_MAX = 16_000;
/** What Save makes of these screens: "2 pictures in a zip, 780 × 1,688". */
export const exportSummary = (screens: ReadonlyArray<Pick<GrantedScreen, "width" | "height">>, as: FileKind, scale: number): string => {
  const n = screens.length;
  const first = screens[0];
  if (first === undefined) return "Pick a screen";
  if (as === "pdf") return n === 1 ? "1 page" : `${n} pages`;
  if (as === "zip") return n === 1 ? "1 screen" : `${n} linked screens`;
  const files = n === 1 ? "1 file" : `${n} files in a zip`;
  const same = screens.every((s) => s.width === first.width && s.height === first.height);
  if (as !== "png" || !same || Math.max(first.width, first.height) * scale > PICTURE_MAX) return files;
  return `${files}, ${(first.width * scale).toLocaleString("en-US")} × ${(first.height * scale).toLocaleString("en-US")}`;
};

const made = async ({ id, version, screens, selector, scale, clear }: ExportOf, as: ExportKind): Promise<ExportedFile | null> => {
  const r = await call<ExportedFile, unknown>((c) => c.ExportArtifact({ id, version, as, ...(screens === undefined ? {} : { screens: [...screens] }), ...(selector === undefined ? {} : { selector }), ...(scale === undefined ? {} : { scale }), ...(clear === undefined ? {} : { clear }) }));
  if (r.ok) return r.value;
  pushNoticeToast(r.error instanceof ArtifactFailed && r.error.reason === "no-printer" ? "Only the Mac app makes pictures." : `Couldn't make the ${EXPORT_NAMES[as]}.`);
  return null;
};

/** False when there is no file; a toast said why. */
export const saveExport = async (of: ExportOf, as: ExportKind): Promise<boolean> => {
  const file = await made(of, as);
  if (file !== null) download(file.name, file.bytes, file.type);
  return file !== null;
};

/** The version as a PDF: a design has a page per screen. */
export const savePdf = async ({ id, version, screens }: ExportOf, title: string): Promise<boolean> => {
  const r = await call<{ readonly bytes: Uint8Array }, unknown>((c) => c.PrintArtifact({ id, version, ...(screens === undefined ? {} : { screens: [...screens] }) }));
  if (r.ok) download(`${fileNameOf(title)}.pdf`, r.value.bytes, PDF_TYPE);
  else pushNoticeToast(r.error instanceof ArtifactFailed && r.error.reason === "no-printer" ? "Only the Mac app makes PDFs." : "Couldn't make a PDF of this.");
  return r.ok;
};

/** The screens and what to do with them, on the clipboard, for an agent that has no Aftermath. */
export const copyForAgent = async (of: { readonly id: string; readonly version: number; readonly title: string; readonly screens: readonly GrantedScreen[]; readonly tweaks: readonly DesignTweak[] }): Promise<void> => {
  const pages = await Promise.all(of.screens.map((s) => call((c) => c.ReadDesignScreen({ id: of.id, version: of.version, screen: s.id }))));
  const screens = of.screens.flatMap((s, i) => {
    const page = pages[i]!;
    return page.ok ? [{ ...s, html: page.value.html }] : [];
  });
  try {
    if (screens.length < of.screens.length) throw new Error("a screen could not be read");
    await navigator.clipboard.writeText(designCopyPrompt({ title: of.title, screens, tweaks: of.tweaks }));
    pushNoticeToast("Copied. Paste it into any agent.");
  } catch {
    pushNoticeToast("Couldn't copy it.");
  }
};

export const copyExport = async (of: ExportOf, as: "png" | "svg" | "html"): Promise<void> => {
  const file = await made(of, as);
  if (file === null) return;
  try {
    if (as === "png") await navigator.clipboard.write([new ClipboardItem({ "image/png": new Blob([file.bytes as BlobPart], { type: "image/png" }) })]);
    else await navigator.clipboard.writeText(new TextDecoder().decode(file.bytes));
    pushNoticeToast(`Copied as ${EXPORT_NAMES[as]}.`);
  } catch {
    pushNoticeToast("Couldn't copy it.");
  }
};

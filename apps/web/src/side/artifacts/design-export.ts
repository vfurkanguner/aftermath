import { ArtifactFailed, type ExportedFile, type ExportKind } from "@aftermath/contracts";
import { pushNoticeToast } from "@/board/toast-store";
import { call } from "@/data/connection";
import { download } from "./download";

/* An artifact, a screen or one element of it as a file, or on the clipboard. */

export interface ExportOf {
  readonly id: string;
  readonly version: number;
  /** A design's screens, by id; none named: every one that shows. */
  readonly screens?: readonly string[];
  readonly selector?: string;
}
export const EXPORT_NAMES: Readonly<Record<ExportKind, string>> = { png: "PNG", svg: "SVG", html: "HTML", zip: "Zip" };

const made = async ({ id, version, screens, selector }: ExportOf, as: ExportKind): Promise<ExportedFile | null> => {
  const r = await call<ExportedFile, unknown>((c) => c.ExportArtifact({ id, version, as, ...(screens === undefined ? {} : { screens: [...screens] }), ...(selector === undefined ? {} : { selector }) }));
  if (r.ok) return r.value;
  pushNoticeToast(r.error instanceof ArtifactFailed && r.error.reason === "no-printer" ? "Only the Mac app makes pictures." : `Couldn't make the ${EXPORT_NAMES[as]}.`);
  return null;
};

export const saveExport = async (of: ExportOf, as: ExportKind): Promise<void> => {
  const file = await made(of, as);
  if (file !== null) download(file.name, file.bytes, file.type);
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

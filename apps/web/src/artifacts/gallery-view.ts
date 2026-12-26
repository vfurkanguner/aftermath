import type { Artifact, ArtifactKind } from "@aftermath/contracts";
import type { IconName } from "@/components/ui/icon";

/* What the Artifacts gallery shows, pure. */

export type GalleryKind = "all" | ArtifactKind;
export const GALLERY_KINDS: ReadonlyArray<{ readonly value: GalleryKind; readonly label: string }> = [
  { value: "all", label: "All" },
  { value: "design", label: "Designs" },
  { value: "page", label: "Pages" },
  { value: "whiteboard", label: "Whiteboards" },
  { value: "sheet", label: "Spreadsheets" },
  { value: "pdf", label: "PDFs" },
  { value: "system", label: "Design systems" },
];
const KINDS: Readonly<Record<ArtifactKind, { readonly label: string; readonly icon: IconName }>> = {
  page: { label: "Page", icon: "artifact" },
  design: { label: "Design", icon: "design" },
  pdf: { label: "PDF", icon: "filePdf" },
  sheet: { label: "Spreadsheet", icon: "table" },
  system: { label: "Design system", icon: "system" },
  whiteboard: { label: "Whiteboard", icon: "whiteboard" },
};
export const kindLabel = (kind: ArtifactKind): string => KINDS[kind].label;
export const kindIcon = (kind: ArtifactKind | undefined): IconName => KINDS[kind ?? "page"].icon;

/** `projectId` null: every project's. */
export const filterArtifacts = (all: readonly Artifact[], by: { readonly kind: GalleryKind; readonly projectId: string | null; readonly query: string }): Artifact[] => {
  const words = by.query.trim().toLocaleLowerCase().split(/\s+/);
  return all.filter(
    (a) => (by.kind === "all" || a.kind === by.kind) && (by.projectId === null || a.projectId === by.projectId) && words.every((w) => a.title.toLocaleLowerCase().includes(w)),
  );
};
